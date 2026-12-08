use crate::d3d11::{self, create_d3d_device};
use crate::script::should_stop_current_script;
use opencv::{
    core::{CV_8UC4, Mat},
    imgproc,
    prelude::*,
};
use scopeguard::guard;
use std::{
    cell::RefCell,
    mem::zeroed,
    ptr,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use thiserror::Error;
use windows::{
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::{
            Direct3D11::*,
            Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
            Gdi::{
                BITMAP, BITMAPINFO, BITMAPINFOHEADER, BitBlt, ClientToScreen,
                CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject,
                GetDIBits, GetObjectW, GetWindowDC, HBITMAP, HDC, HGDIOBJ, RGBQUAD, ReleaseDC,
                SRCCOPY, SelectObject,
            },
        },
        Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow},
        System::WinRT::{
            Direct3D11::IDirect3DDxgiInterfaceAccess,
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::{GetClientRect, GetWindowRect, PW_RENDERFULLCONTENT},
    },
};
use windows_core::Interface;
#[derive(Error, Debug)]
pub enum UtilError {
    #[error("WinAPI 错误: {0}")]
    WINAPI(String),
    #[error("OpenCV 错误: {0}")]
    OpenCV(String),
}
/// 把 HBITMAP 读为 32bpp 自顶向下 BGRA Mat，GetDIBits 直写 Mat 内存。
fn hbitmap_to_bgra_mat(hbmp: HBITMAP) -> Result<Mat, UtilError> {
    unsafe {
        // Query bitmap size via GetObjectW
        let mut bmp: BITMAP = zeroed();
        let got = GetObjectW(
            hbmp.into(),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bmp as *mut _ as *mut _),
        );
        if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight == 0 {
            return Err(UtilError::WINAPI("GetObjectW failed".to_string()));
        }
        let width = bmp.bmWidth;
        let height = bmp.bmHeight.abs(); // ensure positive

        // Create a memory DC and select the bitmap
        let hdc: HDC = CreateCompatibleDC(None);
        if hdc.0 == std::ptr::null_mut() {
            return Err(UtilError::WINAPI("CreateCompatibleDC failed".to_string()));
        }
        let old: HGDIOBJ = SelectObject(hdc, HGDIOBJ::from(hbmp));
        if old.0 == std::ptr::null_mut() {
            let _ = DeleteDC(hdc);
            return Err(UtilError::WINAPI("SelectObject failed".to_string()));
        }

        // Request 32bpp top-down BGRA
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -(height as i32), // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0, // BI_RGB值为0
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD::default(); 1],
        };

        // 自有 Mat 行连续，GetDIBits 直接写入像素缓冲
        let mut mat_bgra = Mat::new_rows_cols(height, width, CV_8UC4)
            .map_err(|e| UtilError::OpenCV(format!("Mat::new_rows_cols: {e}")))?;
        let scanlines = GetDIBits(
            hdc,
            hbmp,
            0,
            height as u32,
            Some(mat_bgra.data_mut() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        // Restore and free DC
        SelectObject(hdc, old);
        let _ = DeleteDC(hdc);

        if scanlines == 0 {
            return Err(UtilError::WINAPI("GetDIBits failed".to_string()));
        }

        Ok(mat_bgra)
    }
}

/// 检查并调整窗口大小。
///
/// - `target_width/target_height` 为目标客户区宽高；
/// - 当客户区尺寸不一致时，将窗口调整到目标尺寸并移动到 0,0。
pub fn check_size(hwnd: HWND, target_width: i32, target_height: i32) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::MoveWindow;

    if hwnd.is_invalid() {
        return false;
    }

    let Ok((window_rect, client_rect, _, _)) = get_window_and_client_rect(hwnd, false) else {
        println!("获取窗口/客户区矩形失败");
        return false;
    };

    let client_width = client_rect.right - client_rect.left;
    let client_height = client_rect.bottom - client_rect.top;

    if client_width != target_width || client_height != target_height {
        let window_width = window_rect.right - window_rect.left;
        let window_height = window_rect.bottom - window_rect.top;
        let new_window_width = target_width + (window_width - client_width);
        let new_window_height = target_height + (window_height - client_height);

        unsafe {
            if MoveWindow(hwnd, 0, 0, new_window_width, new_window_height, true).is_err() {
                return false;
            }
        }
    }

    true
}

/// 获取窗口/客户区矩形与客户区在窗口内的偏移。
///
/// `prefer_dwm` 为真时优先使用 DWM 扩展边框（不含阴影）作为基准矩形，用于 WGC 对齐；
/// DWM 调用失败或为假时退回 GetWindowRect。
/// 返回 `(基准矩形, 客户区矩形, offset_x, offset_y)`。
fn get_window_and_client_rect(
    hwnd: HWND,
    prefer_dwm: bool,
) -> Result<(RECT, RECT, i32, i32), UtilError> {
    unsafe {
        let mut base_rect = RECT::default();
        let mut client_rect = RECT::default();
        // 窗口完整矩形（屏幕坐标系，包含非客户区）
        GetWindowRect(hwnd, &mut base_rect)
            .map_err(|e| UtilError::WINAPI(format!("GetWindowRect: {e}")))?;

        if prefer_dwm {
            let mut dwm_rect = RECT::default();
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut dwm_rect as *mut _ as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_ok()
            {
                base_rect = dwm_rect;
            }
        }

        // 客户区矩形（窗口相对坐标系，仅内部区域，left/top=0）
        GetClientRect(hwnd, &mut client_rect)
            .map_err(|e| UtilError::WINAPI(format!("GetClientRect: {e}")))?;
        let mut client_origin = POINT::default();
        let _ = ClientToScreen(hwnd, &mut client_origin);
        let offset_x = client_origin.x - base_rect.left;
        let offset_y = client_origin.y - base_rect.top;

        Ok((base_rect, client_rect, offset_x, offset_y))
    }
}

/// 将 ROI 约束到给定边界内，返回 `(x, y, w, h)`。
///
/// 参数说明：
/// - `bound_w/bound_h`: 边界尺寸
/// - `roi`: 可选 `(x, y, w, h)`，坐标相对边界左上角
/// - 当 ROI 无效（宽高<=0 或与边界无交集）时返回 `None`。
fn normalize_roi_in_bounds(
    bound_w: i32,
    bound_h: i32,
    roi: Option<(i32, i32, i32, i32)>,
) -> Option<(i32, i32, i32, i32)> {
    if bound_w <= 0 || bound_h <= 0 {
        return None;
    }
    let Some((x, y, w, h)) = roi else {
        return Some((0, 0, bound_w, bound_h));
    };
    if w <= 0 || h <= 0 {
        return None;
    }

    let (x0, x1) = clamp_span(x, w as i64, bound_w)?;
    let (y0, y1) = clamp_span(y, h as i64, bound_h)?;
    Some((x0, y0, x1 - x0, y1 - y0))
}

/// 将 `[start, start+len)` 区段钳制到 `[0, bound)` 内，返回 `(s0, s1)`，空区间返回 None。
fn clamp_span(start: i32, len: i64, bound: i32) -> Option<(i32, i32)> {
    let s0 = start.clamp(0, bound);
    let s1 = (start as i64 + len).clamp(0, bound as i64) as i32;
    if s1 <= s0 {
        return None;
    }
    Some((s0, s1))
}

/// 为窗口创建 WGC 采集项。
fn create_capture_item(hwnd: HWND) -> Option<GraphicsCaptureItem> {
    let interop =
        windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().ok()?;
    unsafe {
        match interop.CreateForWindow(hwnd) {
            Ok(item) => Some(item),
            Err(e) => {
                println!("CreateForWindow: {e}");
                None
            }
        }
    }
}

/// 从采集帧提取 D3D 纹理。
fn get_d3d_texture_from_frame(
    frame: &windows::Graphics::Capture::Direct3D11CaptureFrame,
) -> Option<ID3D11Texture2D> {
    let surface = frame.Surface().ok()?;
    let access = surface.cast::<IDirect3DDxgiInterfaceAccess>().ok()?;
    unsafe { access.GetInterface::<ID3D11Texture2D>().ok() }
}

use std::collections::HashMap;

/// 会话空闲回收超时，超时未被取帧则关闭释放系统资源。
const WGC_SERVER_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// 对齐几何缓存有效期。
const WGC_ALIGNMENT_TTL: Duration = Duration::from_millis(250);
/// 新建服务器后的首帧等待上限。
const WGC_FIRST_FRAME_WAIT: Duration = Duration::from_millis(100);
/// 消费者和待取帧各可能持有一个槽位，第三个槽位留给采集端。
const WGC_FRAME_POOL_BUFFERS: i32 = 3;

/// 常驻 GPU 纹理及其创建参数缓存。
struct GpuSurface {
    texture: ID3D11Texture2D,
    desc: D3D11_TEXTURE2D_DESC,
}

impl GpuSurface {
    fn matches(&self, desc: &D3D11_TEXTURE2D_DESC) -> bool {
        self.desc.Width == desc.Width
            && self.desc.Height == desc.Height
            && self.desc.Format.0 == desc.Format.0
    }
}

/// 确保槽位纹理与 desc 的尺寸/格式匹配，失配时按给定 usage/cpu_access 重建。
fn ensure_gpu_surface(
    device: &ID3D11Device,
    slot: &mut Option<GpuSurface>,
    desc: &D3D11_TEXTURE2D_DESC,
    usage: D3D11_USAGE,
    cpu_access: u32,
) -> Option<()> {
    if slot.as_ref().map(|s| !s.matches(desc)).unwrap_or(true) {
        let mut new_desc = *desc;
        new_desc.Usage = usage;
        new_desc.BindFlags = 0;
        new_desc.CPUAccessFlags = cpu_access;
        new_desc.MiscFlags = 0;

        let mut texture = None;
        unsafe {
            device
                .CreateTexture2D(&new_desc, None, Some(&mut texture))
                .ok()?
        };
        *slot = Some(GpuSurface {
            texture: texture?,
            desc: new_desc,
        });
    }
    Some(())
}

#[derive(Default)]
/// 采集运行计数。
struct WgcStats {
    gpu_frames: u64,
    fetches: u64,
    cache_hits: u64,
    readbacks: u64,
    readback_us: u64,
    gdi_fallbacks: u64,
}

/// 常驻 GPU 采集管线：持续会话 + 持有最新帧的常驻纹理。
struct GpuPipeline {
    d3d_device: ID3D11Device,
    d3d_context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,

    frame_pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    item: GraphicsCaptureItem,

    last_size: SizeInt32,
    target_hwnd: HWND,

    latest_gpu: Option<GpuSurface>,
    published_seq: u64,

    staging_surface: Option<GpuSurface>,
    frame_arrived_token: i64,
    alignment_cache: Option<(Instant, WindowGeometry)>,
}

/// 窗口几何：基准窗口矩形与客户区尺寸、客户区在窗口内的偏移。
#[derive(Clone, Copy)]
struct WindowGeometry {
    window_w: i32,
    window_h: i32,
    client_w: i32,
    client_h: i32,
    offset_x: i32,
    offset_y: i32,
}

/// 客户区在纹理中的可视区域：view 为纹理像素尺寸，crop 为左上角在纹理中的像素位置。
#[derive(Clone, Copy)]
struct SourceView {
    view_w: i32,
    view_h: i32,
    crop_x: i32,
    crop_y: i32,
}

impl GpuPipeline {
    /// 发布一帧到常驻 GPU 纹理，仅 GPU 拷贝，无 CPU 回读。
    fn publish_frame(&mut self, frame: Direct3D11CaptureFrame, stats: &mut WgcStats) {
        let texture = match get_d3d_texture_from_frame(&frame) {
            Some(t) => t,
            None => return,
        };
        let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut tex_desc) };
        if tex_desc.Width == 0 || tex_desc.Height == 0 {
            return;
        }

        let content = frame.ContentSize().ok();

        if ensure_gpu_surface(
            &self.d3d_device,
            &mut self.latest_gpu,
            &tex_desc,
            D3D11_USAGE_DEFAULT,
            0,
        )
        .is_none()
        {
            return;
        }

        {
            let Some(surface) = self.latest_gpu.as_ref() else {
                return;
            };
            unsafe { self.d3d_context.CopyResource(&surface.texture, &texture) };
            drop(frame);
        }
        self.published_seq += 1;
        stats.gpu_frames += 1;

        if let Some(content) = content {
            if (content.Width != self.last_size.Width || content.Height != self.last_size.Height)
                && self
                    .frame_pool
                    .Recreate(
                        &self.winrt_device,
                        DirectXPixelFormat::B8G8R8A8UIntNormalized,
                        WGC_FRAME_POOL_BUFFERS,
                        content,
                    )
                    .is_ok()
            {
                self.last_size = content;
                self.alignment_cache = None;
            }
        }
    }

    /// 计算客户区在纹理中的可视区域。
    fn source_view(&mut self, tex_w: i32, tex_h: i32) -> Option<(i32, i32, SourceView)> {
        let should_refresh = self
            .alignment_cache
            .map(|(ts, _)| ts.elapsed() >= WGC_ALIGNMENT_TTL)
            .unwrap_or(true);
        if should_refresh {
            self.alignment_cache = get_window_and_client_rect(self.target_hwnd, true).ok().map(
                |(window_rect, client_rect, ox, oy)| {
                    (
                        Instant::now(),
                        WindowGeometry {
                            window_w: (window_rect.right - window_rect.left).max(1),
                            window_h: (window_rect.bottom - window_rect.top).max(1),
                            client_w: (client_rect.right - client_rect.left).max(1),
                            client_h: (client_rect.bottom - client_rect.top).max(1),
                            offset_x: ox.max(0),
                            offset_y: oy.max(0),
                        },
                    )
                },
            );
        }
        let geometry = self
            .alignment_cache
            .map(|(_, g)| g)
            .unwrap_or(WindowGeometry {
                window_w: tex_w,
                window_h: tex_h,
                client_w: tex_w,
                client_h: tex_h,
                offset_x: 0,
                offset_y: 0,
            });

        let tex_w_f = tex_w as f64;
        let tex_h_f = tex_h as f64;
        let sx_window = tex_w_f / geometry.window_w as f64;
        let sy_window = tex_h_f / geometry.window_h as f64;
        let sx_client = tex_w_f / geometry.client_w as f64;
        let sy_client = tex_h_f / geometry.client_h as f64;

        let view = if (sx_window - sy_window).abs() + 1e-6 < (sx_client - sy_client).abs() {
            let crop_x = ((geometry.offset_x as f64) * sx_window).round() as i32;
            let crop_y = ((geometry.offset_y as f64) * sy_window).round() as i32;
            let crop_x = crop_x.clamp(0, tex_w - 1);
            let crop_y = crop_y.clamp(0, tex_h - 1);
            let view_w = ((geometry.client_w as f64) * sx_window).round() as i32;
            let view_h = ((geometry.client_h as f64) * sy_window).round() as i32;
            SourceView {
                view_w: view_w.clamp(1, tex_w - crop_x),
                view_h: view_h.clamp(1, tex_h - crop_y),
                crop_x,
                crop_y,
            }
        } else {
            SourceView {
                view_w: geometry.client_w.min(tex_w).max(1),
                view_h: geometry.client_h.min(tex_h).max(1),
                crop_x: 0,
                crop_y: 0,
            }
        };
        Some((geometry.client_w, geometry.client_h, view))
    }

    /// 从常驻 GPU 纹理回读 ROI，输出 BGR Mat。
    fn readback_roi(&mut self, roi: Option<(i32, i32, i32, i32)>) -> Option<Box<Mat>> {
        let tex_w = self.latest_gpu.as_ref()?.desc.Width as i32;
        let tex_h = self.latest_gpu.as_ref()?.desc.Height as i32;

        let (client_w, client_h, view) = self.source_view(tex_w, tex_h)?;
        let (roi_x, roi_y, roi_w, roi_h) = normalize_roi_in_bounds(client_w, client_h, roi)?;
        let src_box = compute_roi_box(
            tex_w, tex_h, client_w, client_h, &view, roi_x, roi_y, roi_w, roi_h,
        )?;
        let out_w = (src_box.2 - src_box.0).max(1);
        let out_h = (src_box.3 - src_box.1).max(1);

        let mut want_desc = self.latest_gpu.as_ref()?.desc;
        want_desc.Width = out_w as u32;
        want_desc.Height = out_h as u32;
        ensure_gpu_surface(
            &self.d3d_device,
            &mut self.staging_surface,
            &want_desc,
            D3D11_USAGE_STAGING,
            D3D11_CPU_ACCESS_READ.0 as u32,
        )?;

        let src_box_d3d = D3D11_BOX {
            left: src_box.0 as u32,
            top: src_box.1 as u32,
            front: 0,
            right: src_box.2 as u32,
            bottom: src_box.3 as u32,
            back: 1,
        };
        let gpu = &self.latest_gpu.as_ref()?.texture;
        let staging = &self.staging_surface.as_ref()?.texture;
        unsafe {
            self.d3d_context.CopySubresourceRegion(
                staging,
                0,
                0,
                0,
                0,
                gpu,
                0,
                Some(&src_box_d3d as *const D3D11_BOX),
            )
        };

        let mut mapped = Default::default();
        unsafe {
            self.d3d_context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .ok()?;
        }
        let _unmap_guard = guard((), |_| unsafe { self.d3d_context.Unmap(staging, 0) });

        // 零拷贝视图直接覆在映射内存上，cvtColor 原生支持 stride；头 Mat 不持有数据，
        // 必须在 Unmap 守卫之前析构（内层作用域保证）。
        let mat_bgr = {
            let mat_bgra = unsafe {
                Mat::new_rows_cols_with_data_unsafe(
                    out_h,
                    out_w,
                    CV_8UC4,
                    mapped.pData,
                    mapped.RowPitch as usize,
                )
                .ok()?
            };
            let mut mat_bgr = Mat::default();
            imgproc::cvt_color(&mat_bgra, &mut mat_bgr, imgproc::COLOR_BGRA2BGR, 0).ok()?;
            mat_bgr
        };
        Some(Box::new(mat_bgr))
    }
}

impl Drop for GpuPipeline {
    fn drop(&mut self) {
        let _ = self.frame_pool.RemoveFrameArrived(self.frame_arrived_token);
        let _ = self.session.Close();
        let _ = self.frame_pool.Close();
    }
}

/// 将逻辑 ROI 映射为纹理像素盒 `(x0, y0, x1, y1)`，非法返回 `None`。
/// `tex_*` 为纹理尺寸，`client_*` 为逻辑客户区尺寸，`view` 描述客户区在纹理中的位置，`roi_*` 为已归一化的逻辑 ROI。
fn compute_roi_box(
    tex_w: i32,
    tex_h: i32,
    client_w: i32,
    client_h: i32,
    view: &SourceView,
    roi_x: i32,
    roi_y: i32,
    roi_w: i32,
    roi_h: i32,
) -> Option<(i32, i32, i32, i32)> {
    if tex_w <= 0 || tex_h <= 0 || client_w <= 0 || client_h <= 0 {
        return None;
    }
    if roi_w <= 0 || roi_h <= 0 {
        return None;
    }
    let sx = view.view_w as f64 / client_w as f64;
    let sy = view.view_h as f64 / client_h as f64;
    let x0 = view.crop_x + (roi_x as f64 * sx).round() as i32;
    let y0 = view.crop_y + (roi_y as f64 * sy).round() as i32;
    let w = (roi_w as f64 * sx).round() as i32;
    let h = (roi_h as f64 * sy).round() as i32;
    if w <= 0 || h <= 0 {
        return None;
    }
    let (x0, x1) = clamp_span(x0, w as i64, tex_w)?;
    let (y0, y1) = clamp_span(y0, h as i64, tex_h)?;
    Some((x0, y0, x1, y1))
}

/// 无新帧时复用的 CPU 帧缓存，三字段作为整体同写同换。
struct CpuFrame {
    mat: Box<Mat>,
    roi: Option<(i32, i32, i32, i32)>,
    seq: u64,
}

/// per-hwnd 常驻采集服务器，归属脚本执行线程。
struct WgcCaptureServer {
    pipeline: GpuPipeline,
    cpu_cache: Option<CpuFrame>,
    pending_frame: Arc<(Mutex<Option<Direct3D11CaptureFrame>>, Condvar)>,
    cold_start_pending: bool,
    last_fetch: Instant,
    stats: WgcStats,
}

impl WgcCaptureServer {
    /// 启动指定窗口的常驻采集服务器。
    fn start(hwnd: HWND) -> Option<Self> {
        let (d3d_device, d3d_context) = create_d3d_device().ok()?;
        let winrt_device = d3d11::create_direct3d_device(&d3d_device).ok()?;

        let item = create_capture_item(hwnd)?;
        let size = item.Size().ok()?;
        if size.Width <= 0 || size.Height <= 0 {
            return None;
        }

        let frame_pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            WGC_FRAME_POOL_BUFFERS,
            size,
        )
        .ok()?;

        let pending_frame = Arc::new((Mutex::new(None), Condvar::new()));
        let callback_frame = pending_frame.clone();
        let frame_arrived_handler =
            TypedEventHandler::<Direct3D11CaptureFramePool, _>::new(move |pool, _| {
                let Some(pool) = pool.as_ref() else {
                    return Ok(());
                };
                // 锁外排空帧池只留最新帧，单次换入减少临界区内的 COM 操作。
                let mut latest = None;
                while let Ok(frame) = pool.TryGetNextFrame() {
                    latest = Some(frame);
                }
                if let Some(frame) = latest {
                    if let Ok(mut pending) = callback_frame.0.lock() {
                        *pending = Some(frame);
                    }
                    callback_frame.1.notify_one();
                }
                Ok(())
            });
        let frame_arrived_token = frame_pool.FrameArrived(&frame_arrived_handler).ok()?;

        let session = frame_pool.CreateCaptureSession(&item).ok()?;
        let _ = session.SetIsBorderRequired(false);
        session.StartCapture().ok()?;

        Some(Self {
            pipeline: GpuPipeline {
                d3d_device,
                d3d_context,
                winrt_device,
                frame_pool,
                session,
                item,
                last_size: size,
                target_hwnd: hwnd,
                latest_gpu: None,
                published_seq: 0,
                staging_surface: None,
                frame_arrived_token,
                alignment_cache: None,
            },
            cpu_cache: None,
            pending_frame,
            cold_start_pending: true,
            last_fetch: Instant::now(),
            stats: WgcStats::default(),
        })
    }

    /// 会话是否健康，失效时应重建。
    fn is_healthy(&self) -> bool {
        self.pipeline.item.Size().is_ok()
    }

    /// 非阻塞地取走最新待处理帧。
    fn pump(&mut self) {
        let latest = self
            .pending_frame
            .0
            .lock()
            .ok()
            .and_then(|mut frame| frame.take());
        if let Some(frame) = latest {
            self.pipeline.publish_frame(frame, &mut self.stats);
        }
    }

    /// 有界等待首帧到达 pending 槽位，仅冷启动一次。
    fn wait_pending_frame(&self) {
        let (pending, arrived) = self.pending_frame.as_ref();
        let deadline = Instant::now() + WGC_FIRST_FRAME_WAIT;
        let Ok(mut frame) = pending.lock() else {
            return;
        };
        while frame.is_none() {
            if should_stop_current_script() {
                return;
            }
            let remain = deadline.saturating_duration_since(Instant::now());
            if remain.is_zero() {
                break;
            }
            let Ok((next, _)) = arrived.wait_timeout(frame, remain.min(Duration::from_millis(20)))
            else {
                return;
            };
            frame = next;
        }
    }

    /// 取最新一帧；无新帧时复用缓存，冷启动返回 `None`。
    fn fetch(&mut self, roi: Option<(i32, i32, i32, i32)>) -> Option<Box<Mat>> {
        self.last_fetch = Instant::now();
        self.stats.fetches += 1;

        if self.pipeline.published_seq == 0 && self.cold_start_pending {
            self.cold_start_pending = false;
            self.wait_pending_frame();
        }
        self.pump();

        if self.pipeline.published_seq == 0 {
            return None;
        }

        if let Some(hit) = self.cached(roi, Some(self.pipeline.published_seq)) {
            return Some(hit);
        }

        let started = Instant::now();
        let result = self.pipeline.readback_roi(roi);
        if let Some(ref mat) = result {
            self.stats.readbacks += 1;
            self.stats.readback_us += started.elapsed().as_micros() as u64;
            self.cpu_cache = Some(CpuFrame {
                mat: mat.clone(),
                roi,
                seq: self.pipeline.published_seq,
            });
        }
        result
    }

    /// 命中同 ROI 缓存；`seq` 为 Some 时要求帧新鲜，None 时允许陈旧兜底。
    fn cached(&mut self, roi: Option<(i32, i32, i32, i32)>, seq: Option<u64>) -> Option<Box<Mat>> {
        let frame = self.cpu_cache.as_ref()?;
        if frame.roi != roi {
            return None;
        }
        if seq.is_some_and(|s| frame.seq != s) {
            return None;
        }
        self.stats.cache_hits += 1;
        Some(frame.mat.clone())
    }

    /// 单窗口运行计数 JSON 片段。
    fn stats_entry(&self, hwnd_key: isize) -> String {
        let avg_us = if self.stats.readbacks > 0 {
            self.stats.readback_us / self.stats.readbacks
        } else {
            0
        };
        format!(
            "{{\"hwnd\":{hwnd_key},\"hasFrame\":{},\
            \"gpuFrames\":{},\"fetches\":{},\"cacheHits\":{},\"readbacks\":{},\
            \"avgReadbackUs\":{avg_us},\"gdiFallbacks\":{}}}",
            self.pipeline.published_seq > 0,
            self.stats.gpu_frames,
            self.stats.fetches,
            self.stats.cache_hits,
            self.stats.readbacks,
            self.stats.gdi_fallbacks,
        )
    }
}

thread_local! {
    static WGC_SERVERS: RefCell<HashMap<isize, WgcCaptureServer>> = RefCell::new(HashMap::new());
}

/// 句柄是否仍然有效。
fn is_window_alive(hwnd: HWND) -> bool {
    unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd)).as_bool() }
}

/// WGC 截图（完整客户区）。
pub fn capture_window_wgc(hwnd: HWND) -> Option<Box<Mat>> {
    capture_window_wgc_roi_internal(hwnd, None)
}

/// WGC 截图并按 ROI 裁剪，ROI 相对客户区。
pub fn capture_window_wgc_roi(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) -> Option<Box<Mat>> {
    capture_window_wgc_roi_internal(hwnd, Some((x, y, w, h)))
}

/// WGC 截图内部入口。
fn capture_window_wgc_roi_internal(
    hwnd: HWND,
    roi: Option<(i32, i32, i32, i32)>,
) -> Option<Box<Mat>> {
    if should_stop_current_script() {
        return None;
    }
    if !is_window_alive(hwnd) {
        WGC_SERVERS.with(|cell| {
            cell.borrow_mut().remove(&(hwnd.0 as isize));
        });
        return None;
    }

    // 借用作用域内只产出 WGC 结果；借用结束后单点决定 GDI 回退。
    let outcome = WGC_SERVERS.with(|cell| {
        let mut servers = cell.borrow_mut();
        let key = hwnd.0 as isize;

        let now = Instant::now();
        servers.retain(|_, s| now.duration_since(s.last_fetch) < WGC_SERVER_IDLE_TIMEOUT);

        let need_spawn = match servers.get(&key) {
            Some(server) => !server.is_healthy(),
            None => true,
        };
        if need_spawn {
            servers.remove(&key);
            if let Some(server) = WgcCaptureServer::start(hwnd) {
                servers.insert(key, server);
            }
        }

        let server = servers.get_mut(&key)?;
        let result = server.fetch(roi).or_else(|| server.cached(roi, None));
        if result.is_none() {
            server.stats.gdi_fallbacks += 1;
        }
        result
    });

    outcome.or_else(|| capture_window_with_roi_internal(hwnd, roi))
}

/// 运行计数 JSON，`hwnd` 为空时汇总全部服务器。
pub fn wgc_capture_stats_json(hwnd: Option<isize>) -> String {
    WGC_SERVERS.with(|cell| {
        let servers = cell.borrow();
        let mut entries = Vec::new();
        for (key, server) in servers.iter() {
            if let Some(filter) = hwnd {
                if *key != filter {
                    continue;
                }
            }
            entries.push(server.stats_entry(*key));
        }
        format!("{{\"servers\":[{}]}}", entries.join(","))
    })
}

#[cfg(test)]
mod wgc_server_tests {
    use super::*;

    fn view(view_w: i32, view_h: i32, crop_x: i32, crop_y: i32) -> SourceView {
        SourceView {
            view_w,
            view_h,
            crop_x,
            crop_y,
        }
    }

    #[test]
    fn roi_box_identity_at_full_scale() {
        let result = compute_roi_box(
            1600,
            900,
            1600,
            900,
            &view(1600, 900, 0, 0),
            100,
            50,
            200,
            100,
        );
        assert_eq!(result, Some((100, 50, 300, 150)));
    }

    #[test]
    fn roi_box_scales_with_dpi() {
        let result = compute_roi_box(
            2400,
            1350,
            1600,
            900,
            &view(2400, 1350, 0, 0),
            0,
            30,
            1600,
            900,
        );
        assert_eq!(result, Some((0, 45, 2400, 1350)));
    }

    #[test]
    fn roi_box_applies_window_frame_offset() {
        let result = compute_roi_box(
            1616,
            939,
            1600,
            900,
            &view(1600, 900, 8, 30),
            0,
            0,
            1600,
            900,
        );
        assert_eq!(result, Some((8, 30, 1608, 930)));
    }

    #[test]
    fn roi_box_clamps_and_rejects_invalid() {
        let result = compute_roi_box(
            800,
            600,
            800,
            600,
            &view(800, 600, 0, 0),
            700,
            500,
            200,
            200,
        );
        assert_eq!(result, Some((700, 500, 800, 600)));
        assert_eq!(
            compute_roi_box(800, 600, 800, 600, &view(800, 600, 0, 0), 10, 10, 0, 100),
            None
        );
        assert_eq!(
            compute_roi_box(800, 600, 800, 600, &view(800, 600, 0, 0), 900, 0, 100, 100),
            None
        );
    }

    #[test]
    fn stats_json_empty_without_servers() {
        let json = wgc_capture_stats_json(None);
        assert_eq!(json, "{\"servers\":[]}");
    }
}

// 截图（完整客户区）
pub fn capture_window(hwnd: HWND) -> Option<Box<Mat>> {
    capture_window_with_roi_internal(hwnd, None)
}

/// 截图并直接按 ROI 裁剪（ROI 相对客户区）。
pub fn capture_window_roi(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) -> Option<Box<Mat>> {
    capture_window_with_roi_internal(hwnd, Some((x, y, w, h)))
}

/// GDI 截图内部入口：支持可选 ROI，并在一次 ROI 取图阶段直接返回结果。
fn capture_window_with_roi_internal(
    hwnd: HWND,
    roi: Option<(i32, i32, i32, i32)>,
) -> Option<Box<Mat>> {
    unsafe {
        // 获取窗口矩形
        let (window_rect, client_rect, offset_x, offset_y) =
            match get_window_and_client_rect(hwnd, false) {
                Ok(v) => v,
                Err(e) => {
                    println!("获取窗口/客户区矩形失败: {:?}", e);
                    return None;
                }
            };
        let full_width = window_rect.right - window_rect.left;
        let full_height = window_rect.bottom - window_rect.top;
        let width = client_rect.right - client_rect.left;
        let height = client_rect.bottom - client_rect.top;

        // 检查窗口尺寸
        if width <= 0 || height <= 0 {
            println!("窗口尺寸无效: {}x{}", width, height);
            return None;
        }

        // 获取设备上下文
        let hdc = guard(GetWindowDC(Some(hwnd)), |val| {
            ReleaseDC(Some(hwnd), val);
        });

        // 创建兼容DC
        let hdc_mem = guard(CreateCompatibleDC(Some(*hdc)), |val| {
            let _ = DeleteDC(val);
        });
        if hdc_mem.0 == ptr::null_mut() {
            eprintln!("创建兼容DC失败");
            return None;
        }

        // 创建兼容位图
        let hbitmap = guard(
            CreateCompatibleBitmap(*hdc, full_width, full_height),
            |val| {
                let _ = DeleteObject(val.into());
            },
        );
        if hbitmap.0 == ptr::null_mut() {
            eprintln!("创建兼容位图失败");
            return None;
        }

        // 选择位图
        let old_bitmap = SelectObject(*hdc_mem, (*hbitmap).into());
        if old_bitmap.0 == ptr::null_mut() {
            eprintln!("选择位图失败");
            return None;
        }

        // https://webrtc.googlesource.com/src.git/+/refs/heads/main/modules/desktop_capture/win/window_capturer_win_gdi.cc#301
        let mut is_success =
            PrintWindow(hwnd, *hdc_mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();

        if !is_success {
            is_success = PrintWindow(hwnd, *hdc_mem, PRINT_WINDOW_FLAGS(0)).as_bool();
        }

        if !is_success {
            let _ = BitBlt(*hdc_mem, 0, 0, width, height, Some(*hdc), 0, 0, SRCCOPY).is_ok();
        }

        // 恢复旧位图
        SelectObject(*hdc_mem, old_bitmap);
        // 转换为OpenCV Mat
        let full_mat = hbitmap_to_bgra_mat(*hbitmap).ok()?;
        let (roi_x, roi_y, roi_w, roi_h) = normalize_roi_in_bounds(width, height, roi)?;
        let capture_roi = opencv::core::Rect::new(offset_x + roi_x, offset_y + roi_y, roi_w, roi_h);
        // 先裁出 ROI 再做 BGRA→BGR，避免全图转换；cvtColor 输出为连续自有 Mat
        let roi_mat = match full_mat.roi(capture_roi) {
            Ok(roi_mat) => roi_mat,
            Err(e) => {
                println!("转换位图失败: {:?}", e);
                return None;
            }
        };
        let mut mat_bgr = Mat::default();
        imgproc::cvt_color(&roi_mat, &mut mat_bgr, imgproc::COLOR_BGRA2BGR, 0).ok()?;
        Some(Box::new(mat_bgr))
    }
}
