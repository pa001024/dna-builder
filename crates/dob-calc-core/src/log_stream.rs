//! 运行日志流：wasm 构建下经宿主导入 `env.dobcc_log` 实时推送，原生构建只累积到结果。
//!
//! 浏览器 worker 在长时间搜索期间逐行转发进度，避免所有日志都等到计算结束才一次性返回。

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    /// 宿主日志回调：读取线性内存 `ptr..ptr+len` 的 UTF-8 行（仅调用期间有效）
    fn dobcc_log(ptr: *const u8, len: usize);
}

/// 推送一行日志。非 wasm 构建为空操作（结果日志仍由 [`LogSink`] 保存）。
pub fn emit_log(line: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        // SAFETY: 指针与长度只在本调用期间有效，宿主只读取、不保留。
        unsafe { dobcc_log(line.as_ptr(), line.len()) }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = line;
    }
}

/// 带流式输出的日志缓冲：`push` 先推送给宿主，再写入最终结果。
#[derive(Default)]
pub struct LogSink {
    lines: Vec<String>,
}

impl LogSink {
    /// 以首行创建（首行同样推送）
    pub fn with_line(line: impl Into<String>) -> Self {
        let mut sink = Self::default();
        sink.push(line.into());
        sink
    }

    /// 追加一行：实时推送 + 写入结果
    pub fn push(&mut self, line: String) {
        emit_log(&line);
        self.lines.push(line);
    }

    /// 取出最终日志
    pub fn into_lines(self) -> Vec<String> {
        self.lines
    }
}
