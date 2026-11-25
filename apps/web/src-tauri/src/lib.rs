//! 应用入口：只负责插件注册、托盘装配与 Tauri 命令注册，
//! 具体命令实现按领域拆分在 `commands/` 下，脚本运行时实现位于 `dob-script-runtime` crate。

mod commands;
mod submodules;
mod update;
mod util;

use tauri::Manager;

/// 应用主入口：注册插件、装配托盘并启动 Tauri 应用。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 更新 helper / 命令行模式必须在 Tauri 初始化前截获，避免注册单实例、抢占窗口
    if let Some(exit_code) = update::handle_process_modes() {
        std::process::exit(exit_code);
    }

    let mut app = tauri::Builder::default();
    // 单实例必须最先注册：插件按注册顺序运行，它要在 deep-link 插件就绪前接管二次启动
    // （对应 dob-app 的 launchMode=singleTop；deep-link 特性把新实例的参数先喂给 deep-link 插件）
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        app = app.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // 热启深链：把已运行的主窗口拉到前台，前端 onOpenUrl 会收到链接并跳转
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    app = app
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "windows")]
    {
        app = app
            .plugin(tauri_plugin_autostart::Builder::new().build())
            // 克隆窗口的几何由 desktop-clone 自己持久化，避免与插件双写
            .plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_denylist(&["desktop-clone"])
                    .build(),
            );
    }
    app = app.manage(submodules::desktop_clone::CloneManager::new());
    app = app.manage(commands::log_analysis::LogAnalysisState::default());
    app.setup(|app| {
        // helper 退出后旧 exe 的锁才会释放，启动时顺手清理
        if let Ok(current_exe) = std::env::current_exe() {
            update::cleanup_old_install(&current_exe);
        }

        let handle = app.handle();
        submodules::desktop_clone::initialize(handle);
        // 孤儿清理必须同步完成：会话 ID 会被复用，晚到执行可能误杀新会话
        submodules::desktop_clone::cleanup_orphan_session(handle);
        // 上次崩溃遗留的临时投送任务在后台清理（任务名带前缀，不影响用户任务）
        std::thread::spawn(|| {
            submodules::desktop_clone::launcher::cleanup_stale_tasks();
        });
        let window = app.get_webview_window("main").unwrap();
        // window.set_shadow(true).expect("Unsupported platform!");
        // window.open_devtools();

        #[cfg(target_os = "macos")]
        apply_vibrancy(&window, NSVisualEffectMaterial::HudWindow, None, None)
            .expect("Unsupported platform! 'apply_vibrancy' is only supported on macOS");

        #[cfg(target_os = "windows")]
        {
            use sysinfo::System;
            use tauri::menu::*;
            use tauri::tray::*;
            use window_vibrancy::*;

            use commands::window::apply_material;
            let mut sys = System::new_all();
            sys.refresh_all();

            let submenu = SubmenuBuilder::new(handle, "材质")
                .check("None", "None")
                .check("Blur", "Blur")
                .check("Acrylic", "Acrylic")
                .check("Mica", "Mica")
                .check("Mica_Dark", "Mica_Dark")
                .check("Mica_Tabbed", "Mica_Tabbed")
                .check("Mica_Tabbed_Dark", "Mica_Tabbed_Dark")
                .build()?;
            let menu = MenuBuilder::new(app)
                .items(&[&submenu])
                .text("desktop-clone", "桌面分身")
                .separator()
                .text("exit", "退出 (&Q)")
                .build()?;

            let set_mat_check = move |x: &str| {
                submenu.items().unwrap().iter().for_each(|item| {
                    if let Some(check_menuitem) = item.as_check_menuitem() {
                        let _ = check_menuitem.set_checked(check_menuitem.id() == x);
                    }
                });
            };
            if let Some(version) = System::os_version() {
                if version.starts_with("11") {
                    let acrylic_available = apply_acrylic(&window, Some((0, 0, 0, 0))).is_ok();
                    if acrylic_available {
                        println!("Acrylic is available");
                        set_mat_check("Acrylic");
                    }
                } else if version.starts_with("10") {
                    let blur_available = apply_blur(&window, Some((0, 0, 0, 0))).is_ok();
                    if blur_available {
                        println!("Blur is available");
                        set_mat_check("Blur");
                    }
                } else {
                    set_mat_check("None");
                }
            }

            let _tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |_app, event| match event.id().as_ref() {
                    "desktop-clone" => {
                        submodules::desktop_clone::open_from_tray(_app);
                    }
                    "exit" => {
                        // 先尽力结束子会话，再走正常退出流程
                        submodules::desktop_clone::shutdown(_app);
                        _app.exit(0);
                    }
                    "None" => {
                        set_mat_check("None");
                        let _ = apply_material(window.clone(), "None");
                    }
                    "Blur" => {
                        set_mat_check("Blur");
                        let _ = apply_material(window.clone(), "Blur");
                    }
                    "Acrylic" => {
                        set_mat_check("Acrylic");
                        let _ = apply_material(window.clone(), "Acrylic");
                    }
                    "Mica" => {
                        set_mat_check("Mica");
                        let _ = apply_material(window.clone(), "Mica");
                    }
                    "Mica_Dark" => {
                        set_mat_check("Mica_Dark");
                        let _ = apply_material(window.clone(), "Mica_Dark");
                    }
                    "Mica_Tabbed" => {
                        set_mat_check("Mica_Tabbed");
                        let _ = apply_material(window.clone(), "Mica_Tabbed");
                    }
                    "Mica_Tabbed_Dark" => {
                        set_mat_check("Mica_Tabbed_Dark");
                        let _ = apply_material(window.clone(), "Mica_Tabbed_Dark");
                    }
                    _ => (),
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(webview_window) = app.get_webview_window("main") {
                            if let Ok(is_visible) = webview_window.is_visible() {
                                if is_visible {
                                    let _ = webview_window.hide();
                                } else {
                                    let _ = webview_window.show();
                                    let _ = webview_window.set_focus();
                                }
                            }
                        }
                    }
                })
                .icon(
                    tauri::image::Image::from_bytes(include_bytes!("../icons/icon.ico"))
                        .expect("icon missing"),
                )
                .build(app)?;
        }

        Ok(())
    })
    .invoke_handler(tauri::generate_handler![
        // 应用更新（exe 差量包）
        commands::update::update_check,
        commands::update::update_download,
        commands::update::update_install,
        // 窗口
        commands::window::apply_material,
        commands::window::set_window_style,
        commands::window::get_window_by_process_name,
        commands::window::float_window_set,
        commands::window::float_window_disable,
        commands::window::float_window_trigger,
        commands::window::float_window_state,
        commands::window::screen_bar_taskbar_embed,
        commands::window::screen_bar_taskbar_detach,
        // 系统
        commands::system::app_close,
        commands::system::get_os_version,
        commands::system::get_documents_dir,
        commands::system::list_system_fonts,
        commands::system::read_clipboard_html,
        commands::system::is_launch_at_startup_enabled,
        commands::system::set_launch_at_startup_enabled,
        // 内存清理（仅工作集修剪）
        commands::mem::mem_clean_supported,
        commands::mem::query_working_set,
        commands::mem::trim_game_working_set,
        // 运行环境诊断
        commands::diagnostics::get_diagnostics,
        commands::diagnostics::install_webview2,
        // 小小狩月人奖励管道
        commands::afk_support::afk_bridge_start,
        commands::afk_support::afk_bridge_stop,
        commands::afk_support::afk_bridge_status,
        // 实时日志分析（EM.log 监听）
        commands::log_analysis::log_analysis_start,
        commands::log_analysis::log_analysis_stop,
        commands::log_analysis::log_analysis_status,
        commands::log_analysis::log_analysis_index,
        commands::log_analysis::log_analysis_read_session,
        // 截图 OCR（升华装备截图导入）
        commands::ocr::ocr_recognize_lines,
        // 游戏
        commands::game::get_game_install,
        commands::game::is_game_running,
        commands::game::launch_exe,
        commands::game::launch_normal,
        commands::game::run_as_admin,
        commands::game::check_is_admin,
        commands::game::create_desktop_shortcut,
        commands::game::apply_game_patch,
        // MOD 导入
        commands::mod_import::import_mod,
        commands::mod_import::import_mod_files,
        commands::mod_import::enable_mod,
        commands::mod_import::import_pic,
        commands::mod_import::import_pic_data,
        // 网络
        commands::net::fetch,
        commands::net::get_local_qq,
        // WebSocket 心跳
        commands::websocket::start_heartbeat,
        commands::websocket::stop_heartbeat,
        commands::websocket::send_ws_msg,
        // 下载
        commands::download::download_file,
        commands::download::get_download_progress,
        commands::download::pause_download,
        // 文件系统
        commands::fs::list_script_files,
        commands::fs::read_text_file,
        commands::fs::read_binary_file,
        commands::fs::write_text_file,
        commands::fs::export_binary_file,
        commands::fs::move_file,
        commands::fs::get_file_size,
        commands::fs::get_file_hash,
        commands::fs::cleanup_temp_dir,
        commands::fs::rename_file,
        commands::fs::delete_file,
        commands::fs::path_exists,
        commands::fs::app_data_file,
        commands::fs::remove_dir_all,
        commands::fs::watch_file,
        commands::fs::unwatch_file,
        commands::fs::list_files,
        commands::fs::list_directories,
        // pak 包
        commands::pak::enumerate_pak_files,
        commands::pak::list_pak_files,
        commands::pak::export_pak_files,
        commands::pak::pack_pak_folder,
        commands::pak::decompile_lua_bytecode_files,
        // 解压
        commands::archive::extract_game_assets,
        // 脚本
        commands::script_cmds::run_script,
        commands::script_cmds::exec_script,
        commands::script_cmds::resolve_script_config_request,
        commands::script_cmds::resolve_script_help_request,
        commands::script_cmds::stop_script,
        commands::script_cmds::stop_script_by_path,
        commands::script_cmds::get_script_running_state,
        commands::script_cmds::get_script_runtime_info,
        commands::script_cmds::get_script_mcp_server_state,
        commands::script_cmds::clear_script_mcp_cache,
        commands::script_cmds::clear_script_mcp_status,
        commands::script_cmds::clear_script_mcp_console,
        commands::script_cmds::set_script_mcp_server_enabled,
        commands::script_cmds::sync_script_hotkey_bindings,
        commands::script_cmds::get_script_hotkey_bindings,
        commands::script_cmds::set_script_input_recorder_hotkey_enabled,
        commands::script_cmds::get_script_input_recorder_snapshot,
        commands::script_cmds::clear_script_input_recorder_actions,
        // 云游戏窗口
        commands::cloudgame::open_cloudgame_window,
        commands::cloudgame::get_cloudgame_window_state,
        commands::cloudgame::close_cloudgame_window,
        commands::cloudgame::show_cloudgame_window,
        commands::cloudgame::hide_cloudgame_window,
        commands::cloudgame::focus_cloudgame_window,
        commands::cloudgame::reload_cloudgame_window,
        commands::cloudgame::navigate_cloudgame_window,
        // 桌面分身（Windows 子会话）
        commands::desktop_clone::desktop_clone_status,
        commands::desktop_clone::desktop_clone_capability,
        commands::desktop_clone::desktop_clone_prepare,
        commands::desktop_clone::desktop_clone_open,
        commands::desktop_clone::desktop_clone_connect,
        commands::desktop_clone::desktop_clone_disconnect,
        commands::desktop_clone::desktop_clone_reconnect,
        commands::desktop_clone::desktop_clone_close_session,
        commands::desktop_clone::desktop_clone_hide,
        commands::desktop_clone::desktop_clone_get_options,
        commands::desktop_clone::desktop_clone_set_options,
        commands::desktop_clone::desktop_clone_set_overlay_visible,
        commands::desktop_clone::desktop_clone_set_chrome_height,
        commands::desktop_clone::desktop_clone_diagnose,
        commands::desktop_clone::desktop_clone_send_keys,
        commands::desktop_clone::desktop_clone_launch_program,
        // 局域网设备发现与一键登录同步
        commands::lan_sync::lan_sync_start,
        commands::lan_sync::lan_sync_stop,
        commands::lan_sync::lan_sync_status,
        commands::lan_sync::lan_sync_update_snapshot,
        commands::lan_sync::lan_sync_remove_device,
        commands::lan_sync::lan_sync_resolve_pair,
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
