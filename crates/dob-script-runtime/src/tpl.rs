use base64::{Engine as _, engine::general_purpose};
use opencv::{core::Mat, imgcodecs};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};
use thiserror::Error;

#[derive(Error, Debug)]
pub enum TemplateError {
    #[error("模板文件不存在或路径无效: {0}")]
    FileNotFound(String),

    #[error("图像解码失败，无法加载模板: {0}")]
    ImreadFailed(String),

    #[error("缓存锁获取失败（{0}），可能发生死锁或线程异常")]
    CacheLockFailed(String),

    #[error("Base64 解码失败: {0}")]
    Base64DecodeFailed(String),
}

static TEMPLATE_CACHE: LazyLock<RwLock<HashMap<PathBuf, Box<Mat>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static BASE64_TEMPLATE_CACHE: LazyLock<RwLock<HashMap<String, Box<Mat>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// 获取模板（优先从缓存读取，未命中则加载文件并缓存）
/// 返回Result<Box<Mat>, TemplateError>，方便调用者处理错误
pub fn get_template(path: &str) -> Result<Box<Mat>, TemplateError> {
    let path_buf = Path::new(path)
        .canonicalize()
        .map_err(|e| TemplateError::FileNotFound(format!("{}: {}", path, e)))?;
    let path_str = path_buf.to_string_lossy();

    {
        // 读锁获取失败（通常是poisoned，即持有锁的线程panic）
        let cache = TEMPLATE_CACHE
            .read()
            .map_err(|e| TemplateError::CacheLockFailed(format!("读锁: {}", e)))?;

        if let Some(item) = cache.get(&path_buf) {
            // 注意：Mat::clone()是浅拷贝（仅复制矩阵头，不拷贝像素数据），高效但共享底层数据
            return Ok(item.clone());
        }
    }

    if !path_buf.exists() {
        return Err(TemplateError::FileNotFound(path_str.into_owned()));
    }

    let mat = imgcodecs::imread(&path_str, imgcodecs::IMREAD_UNCHANGED)
        .map_err(|e| TemplateError::ImreadFailed(format!("{}: {:?}", path_str, e)))?;
    let new_template = Box::new(mat);

    {
        let mut cache = TEMPLATE_CACHE
            .write()
            .map_err(|e| TemplateError::CacheLockFailed(format!("写锁: {}", e)))?;

        if let Some(existing_item) = cache.get(&path_buf) {
            return Ok(existing_item.clone());
        }

        cache.insert(path_buf, new_template.clone());
    }

    Ok(new_template)
}

/// 从 base64 字符串获取模板（优先从缓存读取，未命中则解码并缓存）
/// 返回Result<Box<Mat>, TemplateError>，方便调用者处理错误
pub fn get_template_b64(b64_str: &str) -> Result<Box<Mat>, TemplateError> {
    {
        let cache = BASE64_TEMPLATE_CACHE
            .read()
            .map_err(|e| TemplateError::CacheLockFailed(format!("读锁: {}", e)))?;

        if let Some(item) = cache.get(b64_str) {
            return Ok(item.clone());
        }
    }

    let bytes = general_purpose::STANDARD
        .decode(b64_str)
        .map_err(|e| TemplateError::Base64DecodeFailed(format!("解码失败: {}", e)))?;

    let mat = imgcodecs::imdecode(
        &opencv::core::Vector::<u8>::from(bytes),
        imgcodecs::IMREAD_UNCHANGED,
    )
    .map_err(|e| TemplateError::ImreadFailed(format!("解码图像失败: {:?}", e)))?;

    let new_template = Box::new(mat);

    {
        let mut cache = BASE64_TEMPLATE_CACHE
            .write()
            .map_err(|e| TemplateError::CacheLockFailed(format!("写锁: {}", e)))?;

        if let Some(existing_item) = cache.get(b64_str) {
            return Ok(existing_item.clone());
        }

        cache.insert(b64_str.to_string(), new_template.clone());
    }

    Ok(new_template)
}
