// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Tiny blocking HTTP/1.1 client for talking to the existing backend.
//! Only plain `http://` is supported (local / LAN services); the heavy
//! inference stays on the Python service, the Rust frontend only exchanges data.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
}

/// Split `http://host[:port][/prefix]` into `host:port` and optional path prefix.
pub fn parse_base(base: &str) -> Result<(String, String), String> {
    let trimmed = base.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| "仅支持 http:// 开头的后台地址".to_string())?;
    if rest.is_empty() {
        return Err("缺少主机名".to_string());
    }
    let (authority, prefix) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("缺少主机名".to_string());
    }
    let host_port = if authority.contains(':') {
        authority.to_string()
    } else {
        format!("{authority}:80")
    };
    Ok((host_port, prefix.to_string()))
}

pub fn request(
    base: &str,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let (host_port, prefix) = parse_base(base)?;
    let addr = host_port
        .to_socket_addrs()
        .map_err(|e| format!("解析地址失败：{e}"))?
        .next()
        .ok_or_else(|| "无法解析后台地址".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("连接失败：{e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let full_path = format!("{prefix}{path}");
    let payload = body.unwrap_or(&[]);
    let mut req = format!(
        "{method} {full_path} HTTP/1.1\r\nHost: {host_port}\r\nAccept: application/json\r\nConnection: close\r\nContent-Length: {}\r\n",
        payload.len()
    );
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.write_all(payload))
        .and_then(|_| stream.flush())
        .map_err(|e| format!("发送请求失败：{e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取响应失败：{e}"))?;
    parse_response(&raw)
}

fn parse_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "响应格式无效".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "无法解析状态码".to_string())?;
    let mut body = raw[split + 4..].to_vec();

    // Decode chunked transfer encoding when the server does not close-delimit.
    let is_chunked = head
        .lines()
        .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked"));
    if is_chunked {
        body = decode_chunked(&body).unwrap_or(body);
    }
    Ok(HttpResponse { status, body })
}

fn decode_chunked(input: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    loop {
        let line_end = input[i..].windows(2).position(|w| w == b"\r\n")? + i;
        let size_str = std::str::from_utf8(&input[i..line_end]).ok()?.split(';').next()?.trim();
        let size = usize::from_str_radix(size_str, 16).ok()?;
        i = line_end + 2;
        if size == 0 {
            break;
        }
        if i + size > input.len() {
            return None;
        }
        out.extend_from_slice(&input[i..i + size]);
        i += size;
        if input.get(i..i + 2) == Some(b"\r\n") {
            i += 2;
        }
    }
    Some(out)
}

/// Probe the fingering service's `GET /health` endpoint.
pub fn probe_health(base: &str) -> Result<String, String> {
    let resp = request(base, "GET", "/health", None, Duration::from_secs(3))?;
    if resp.status == 200 {
        Ok(resp.text())
    } else {
        Err(format!("HTTP {}", resp.status))
    }
}

/// Ask the backend for the shared score library list (`GET /api/scores`).
pub fn fetch_score_library(base: &str) -> Result<Vec<String>, String> {
    let resp = request(base, "GET", "/api/scores", None, Duration::from_secs(4))?;
    if resp.status != 200 {
        return Err(format!("HTTP {}", resp.status));
    }
    let text = resp.text();
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("解析乐谱库失败：{e}"))?;
    let arr = value.as_array().ok_or_else(|| "乐谱库返回格式无效".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| item.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn one_shot_server(response: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn parses_base_urls() {
        assert_eq!(parse_base("http://127.0.0.1:8765").unwrap(), ("127.0.0.1:8765".to_string(), "".to_string()));
        assert_eq!(parse_base("http://10.0.2.2:8765/prefix/").unwrap(), ("10.0.2.2:8765".to_string(), "/prefix".to_string()));
        assert_eq!(parse_base("http://example.com").unwrap(), ("example.com:80".to_string(), "".to_string()));
        assert!(parse_base("https://example.com").is_err());
        assert!(parse_base("http://").is_err());
    }

    #[test]
    fn gets_health_json() {
        let base = one_shot_server("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{\"ok\":true,\"n\":1}");
        let resp = request(&base, "GET", "/health", None, Duration::from_secs(2)).unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.text(), "{\"ok\":true,\"n\":1}");
    }

    #[test]
    fn decodes_chunked_response() {
        let base = one_shot_server(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n[{\"na\r\n9\r\nme\":\"a\"}]\r\n0\r\n\r\n",
        );
        let resp = request(&base, "GET", "/api/scores", None, Duration::from_secs(2)).unwrap();
        assert_eq!(resp.text(), "[{\"name\":\"a\"}]");
    }

    #[test]
    fn fetch_score_library_extracts_names() {
        let body = "[{\"name\":\"demo.musicxml\",\"mtime\":1},{\"name\":\"scale.xml\",\"mtime\":2}]";
        let raw: &'static str = Box::leak(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .into_boxed_str(),
        );
        let base = one_shot_server(raw);
        let names = fetch_score_library(&base).unwrap();
        assert_eq!(names, vec!["demo.musicxml".to_string(), "scale.xml".to_string()]);
    }

    #[test]
    fn non_200_is_error() {
        let base = one_shot_server("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
        assert!(probe_health(&base).is_err());
    }

    #[test]
    fn connection_refused_is_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let err = probe_health(&format!("http://{addr}")).unwrap_err();
        assert!(err.contains("连接失败"), "{err}");
    }
}
