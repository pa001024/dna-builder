//! 云端 WebSocket 心跳：与服务器保持长连接、断线自动重连与消息收发。

use std::sync::Mutex;

use futures_util::{SinkExt, StreamExt};
use http::header::HeaderValue;
use lazy_static::lazy_static;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio::time;
use tokio_tungstenite::{
    connect_async, tungstenite::client::IntoClientRequest, tungstenite::protocol::Message,
};
use url::Url;

enum WsCommand {
    SendText(String),
    Close,
}

lazy_static! {
    static ref WS_TX: Mutex<Option<mpsc::UnboundedSender<WsCommand>>> = Mutex::new(None);
    static ref WS_CONFIG: Mutex<Option<(String, String)>> = Mutex::new(None); // (userId, token)
    /// 心跳连接引用计数：同账号多处共用一条连接，最后一个持有者 stop 时才真正断开。
    static ref WS_REFCOUNT: Mutex<u32> = Mutex::new(0);
}

/// WebSocket消息响应结构
#[derive(Debug, Deserialize)]
#[allow(dead_code)]
#[allow(non_snake_case)]
struct WsResponse {
    code: u32,
    data: String,
    eventType: u32,
    msg: String,
}

/// 初始化全局WebSocket客户端
/// 参数：连接地址、token、user_id、心跳间隔（秒）
/// 返回值：返回一个Receiver，用于接收第一条消息的data值
fn init_global_ws(
    url_str: &str,
    token: &str,
    user_id: &str,
    interval: u64,
) -> tokio::sync::oneshot::Receiver<String> {
    let (tx, mut rx) = mpsc::unbounded_channel::<WsCommand>();

    let (first_msg_tx, first_msg_rx) = tokio::sync::oneshot::channel();

    {
        let mut global_tx = WS_TX.lock().unwrap();
        *global_tx = Some(tx);
    }

    {
        let mut global_config = WS_CONFIG.lock().unwrap();
        *global_config = Some((user_id.to_string(), token.to_string()));
    }

    let url = Url::parse(url_str).expect("Invalid URL");
    let token = token.to_string();
    let user_id = user_id.to_string();

    tokio::spawn(async move {
        let mut on_connect_tx = Some(first_msg_tx);

        loop {
            println!("[WS] Connecting to {}...", url);

            let request = {
                let mut req = url.as_str().into_client_request().expect("Bad Request");
                let req_headers = req.headers_mut();
                req_headers.insert("token", HeaderValue::from_str(&token).unwrap());
                req_headers.insert("appVersion", HeaderValue::from_str("1.2.0").unwrap());
                req_headers.insert("sourse", HeaderValue::from_str("android").unwrap());
                req
            };

            match connect_async(request).await {
                Ok((ws_stream, _response)) => {
                    println!("[WS] Connected!");
                    let (mut write, mut read) = ws_stream.split();

                    loop {
                        tokio::select! {
                            cmd = rx.recv() => {
                                match cmd {
                                    Some(WsCommand::SendText(text)) => {
                                        if let Err(e) = write.send(Message::Text(text.into())).await {
                                            eprintln!("[WS] Send error: {}", e);
                                            break; // 发送失败，跳出内部循环，触发重连
                                        }
                                    }
                                    Some(WsCommand::Close) => {
                                        if let Err(e) = write.send(Message::Close(None)).await {
                                            eprintln!("[WS] Close error: {}", e);
                                        }
                                        println!("[WS] Closing connection...");
                                        return; // 关闭连接，结束任务
                                    }
                                    None => return, // 通道关闭，彻底结束任务
                                }
                            }

                            _ = time::sleep(time::Duration::from_secs(interval)) => {
                                let ping_message = format!(r#"{{"data":{{"userId":"{}"}},"event":"ping"}}"#, user_id);
                                if let Err(e) = write.send(Message::Text(ping_message.clone().into())).await {
                                    eprintln!("[WS] Heartbeat failed: {}", e);
                                    break; // 发送失败，跳出内部循环，触发重连
                                }
                                println!("[WS] Ping sent: {}", ping_message);
                            }

                            msg = read.next() => {
                                match msg {
                                    Some(Ok(message)) => {
                                        match message {
                                            Message::Text(t) => {
                                                let text = t.to_string();
                                                println!("[WS] Received Text: {}", text);

                                                if let Some(tx) = on_connect_tx.take() {
                                                    match serde_json::from_str::<WsResponse>(&text) {
                                                        Ok(response) => {
                                                            let data_copy = response.data.clone();
                                                            let _ = tx.send(response.data);
                                                            println!("[WS] First message received and returned: {}", data_copy);
                                                        },
                                                        Err(e) => {
                                                            eprintln!("[WS] Failed to parse first message: {}", e);
                                                            let _ = tx.send(String::new());
                                                        }
                                                    }
                                                }
                                            }
                                            Message::Binary(b) => println!("[WS] Received Bytes: {} bytes", b.len()),
                                            Message::Pong(_) => println!("[WS] Received Pong"), // 收到服务器对Ping的回复
                                            Message::Close(_) => {
                                                println!("[WS] Server closed connection");
                                                break;
                                            }
                                            Message::Ping(_) => {
                                            }
                                            _ => {}
                                        }
                                    }
                                    Some(Err(e)) => {
                                        eprintln!("[WS] Read error: {}", e);
                                        break;
                                    }
                                    None => {
                                        eprintln!("[WS] Stream ended");
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[WS] Connection failed: {}", e);
                }
            }

            println!("[WS] Reconnecting in 5 seconds...");
            time::sleep(time::Duration::from_secs(5)).await;
        }
    });

    first_msg_rx
}

/// 公共API：发送消息
#[tauri::command]
pub fn send_ws_msg(text: String) {
    let tx_guard = WS_TX.lock().unwrap();
    if let Some(tx) = &*tx_guard {
        if let Err(e) = tx.send(WsCommand::SendText(text)) {
            eprintln!("Failed to enqueue message: {}", e);
        }
    } else {
        eprintln!("WS Client not initialized yet!");
    }
}

#[tauri::command]
pub async fn start_heartbeat(
    url: String,
    token: String,
    user_id: String,
    interval: u64,
) -> Result<String, String> {
    // 同账号已有连接：直接复用（引用计数+1），省掉关闭 + 500ms + 重连
    let reuse = {
        let tx_guard = WS_TX.lock().unwrap();
        let cfg_guard = WS_CONFIG.lock().unwrap();
        tx_guard.is_some()
            && matches!(&*cfg_guard, Some((uid, tok)) if uid == &user_id && tok == &token)
    };
    if reuse {
        let mut count = WS_REFCOUNT.lock().unwrap();
        *count += 1;
        return Ok("复用已有心跳连接成功".to_string());
    }

    let need_restart = {
        let tx_guard = WS_TX.lock().unwrap();
        tx_guard.is_some()
    };

    if need_restart {
        eprintln!("[WS] Existing client found, closing...");

        let opt_tx = {
            let tx_guard = WS_TX.lock().unwrap();
            tx_guard.clone()
        };

        if let Some(tx) = opt_tx {
            let _ = tx.send(WsCommand::Close);
        }

        {
            let mut global_tx = WS_TX.lock().unwrap();
            *global_tx = None;

            let mut global_config = WS_CONFIG.lock().unwrap();
            *global_config = None;
        }

        tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
    }

    let first_msg_rx = init_global_ws(&url, &token, &user_id, interval);
    // 新连接注册即持有一次引用（首条消息成败都由配对的 stop 释放）
    {
        let mut count = WS_REFCOUNT.lock().unwrap();
        *count = 1;
    }

    match first_msg_rx.await {
        Ok(data) => Ok(data),
        Err(e) => {
            eprintln!("[WS] Failed to receive first message: {}", e);
            Err("Failed to receive first message".to_string())
        }
    }
}

#[tauri::command]
pub async fn stop_heartbeat() -> Result<(), String> {
    // 引用计数>0 说明还有其他持有者，只释放自己的引用，不断开连接
    let remaining = {
        let mut count = WS_REFCOUNT.lock().unwrap();
        if *count > 0 {
            *count -= 1;
        }
        *count
    };
    if remaining > 0 {
        return Ok(());
    }
    let opt_tx = {
        let tx_guard = WS_TX.lock().unwrap();
        tx_guard.clone()
    };
    if let Some(tx) = opt_tx {
        if let Err(e) = tx.send(WsCommand::Close) {
            eprintln!("Failed to send close command: {}", e);
        }
        let mut global_tx = WS_TX.lock().unwrap();
        *global_tx = None;

        let mut global_config = WS_CONFIG.lock().unwrap();
        *global_config = None;
    }
    Ok(())
}
