//! 网络目标快速可达性探测（票 #159）。
//!
//! Windows 列死 SMB 服务器的目录会等 ~21s 才报错，面板在这段时间是空白的。
//! 本模块在真正碰磁盘前先做一次限时 TCP 探测：名字解析阶段单独限时，解析不出
//! 就放行给 Windows 自己报错；解析成功但 SMB 端口不通则判 `ServerSilent`，
//! 让命令层在 ≤2s 内给出结构化错误（错误不带路径，coding-standards §6）。
//!
//! 只探测 SMB redirector：UNC 根按名字排除 WSL / WebDAV，盘符根用
//! `QueryDosDeviceW` 看设备路径里有没有 `LanmanRedirector`（本地盘 / WebDAV /
//! WinFsp 云盘都不误判）。

use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::contract::{DirTarget, IpcError};
use crate::fs::roots;

/// 名字解析阶段限时：DNS / LLMNR 挂起时只等这么久就放行。
const RESOLVE_BUDGET: Duration = Duration::from_millis(500);

/// 整个探测的总限时（票面：2s）。
const PROBE_BUDGET: Duration = Duration::from_secs(2);

/// 静默结果缓存时长：F5 重试时不必每次都重新拨一遍。
const SILENT_CACHE_TTL: Duration = Duration::from_secs(5);

/// 成功结果缓存时长：避免每次列目录都为活着的服务做无谓 TCP 握手。
const REACHABLE_CACHE_TTL: Duration = Duration::from_secs(60);

/// SMB 端口，先 445 再 139。
const SMB_PORTS: [u16; 2] = [445, 139];

/// 探测结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOutcome {
    /// 服务器可达，照常列目录。
    Reachable,
    /// 名字解析成功但所有 SMB 端口都不通 —— 命令层返回 `ServerSilent`。
    ServerSilent,
    /// 不该探测 / 名字解析不出 —— 放行给 Windows 自己报错，避免误判。
    Pass,
}

#[derive(Debug, Clone, Copy)]
struct CacheEntry {
    outcome: ProbeOutcome,
    at: Instant,
}

/// 进程级探测结果缓存（会话内有效，与撤销栈同生命周期口径）。
#[derive(Default)]
pub struct NetProbeCache {
    entries: Mutex<HashMap<String, CacheEntry>>,
}

impl NetProbeCache {
    /// 读缓存；过期或没有结论返回 `None`。
    fn get(&self, server: &str, now: Instant) -> Option<ProbeOutcome> {
        let entries = self.entries.lock().ok()?;
        let entry = entries.get(&server.to_ascii_lowercase())?;
        let ttl = match entry.outcome {
            ProbeOutcome::Reachable => REACHABLE_CACHE_TTL,
            ProbeOutcome::ServerSilent => SILENT_CACHE_TTL,
            ProbeOutcome::Pass => return None,
        };
        (now.duration_since(entry.at) < ttl).then_some(entry.outcome)
    }

    /// 写缓存；`Pass` 不入缓存（名字解析失败会随网络恢复而变化）。
    fn put(&self, server: &str, outcome: ProbeOutcome) {
        if outcome == ProbeOutcome::Pass {
            return;
        }
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(
                server.to_ascii_lowercase(),
                CacheEntry {
                    outcome,
                    at: Instant::now(),
                },
            );
        }
    }
}

static SHARED_CACHE: OnceLock<NetProbeCache> = OnceLock::new();

/// 生产接线用的共享缓存：地址栏解析与列目录共享同一份结论。
pub fn shared_cache() -> &'static NetProbeCache {
    SHARED_CACHE.get_or_init(NetProbeCache::default)
}

/// 列目录 / 解析地址前的守卫；`ServerSilent` 时返回结构化错误。
pub fn guard(target: &DirTarget, cache: &NetProbeCache) -> Result<(), IpcError> {
    match probe_target(target, cache) {
        ProbeOutcome::ServerSilent => Err(IpcError::server_silent("ipc.error.serverSilent")),
        _ => Ok(()),
    }
}

/// 探测一个逻辑目标；非网络目标一律放行。
pub fn probe_target(target: &DirTarget, cache: &NetProbeCache) -> ProbeOutcome {
    let Some(server) = smb_server(target) else {
        return ProbeOutcome::Pass;
    };
    probe_server(&server, cache)
}

fn probe_server(server: &str, cache: &NetProbeCache) -> ProbeOutcome {
    let started = Instant::now();
    if let Some(cached) = cache.get(server, started) {
        return cached;
    }

    let addrs = resolve_addrs(server, RESOLVE_BUDGET);
    let outcome = if addrs.is_empty() {
        // 名字解析不出（含挂起超时）：放行给 Windows 自己报错。
        ProbeOutcome::Pass
    } else {
        let deadline = started + PROBE_BUDGET;
        if deadline <= Instant::now() {
            // 名字解析把 2s 预算吃光了：仍按静默处理，绝不拖过限时。
            ProbeOutcome::ServerSilent
        } else {
            probe_ports(&addrs, &SMB_PORTS, deadline)
        }
    };
    cache.put(server, outcome);
    outcome
}

/// 在独立线程名字解析：超过 `budget` 就放弃等待（线程自行结束），不占 IPC 线程。
fn resolve_addrs(server: &str, budget: Duration) -> Vec<SocketAddr> {
    let (sender, receiver) = mpsc::channel();
    let owned = server.to_owned();
    let spawned = std::thread::Builder::new()
        .name("buddyx-netprobe-resolve".to_owned())
        .spawn(move || {
            let addrs = (owned.as_str(), 0u16)
                .to_socket_addrs()
                .map(|iter| iter.collect::<Vec<_>>())
                .unwrap_or_default();
            let _ = sender.send(addrs);
        });
    match spawned {
        Ok(_) => receiver.recv_timeout(budget).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

/// 对解析出的地址逐个拨 SMB 端口；任一连通即视作服务器活着。
fn probe_ports(addrs: &[SocketAddr], ports: &[u16], deadline: Instant) -> ProbeOutcome {
    for addr in addrs {
        for port in ports {
            let now = Instant::now();
            if now >= deadline {
                return ProbeOutcome::ServerSilent;
            }
            let endpoint = SocketAddr::new(addr.ip(), *port);
            if TcpStream::connect_timeout(&endpoint, deadline - now).is_ok() {
                return ProbeOutcome::Reachable;
            }
        }
    }
    ProbeOutcome::ServerSilent
}

/// 返回需要探测的 SMB 服务器名；非网络目标返回 `None`。
fn smb_server(target: &DirTarget) -> Option<String> {
    if let Some(server) = roots::unc_server(&target.root_id) {
        return smb_server_name(&server);
    }
    roots::drive_letter(&target.root_id)
        .and_then(smb_server_from_drive)
        .and_then(|server| smb_server_name(&server))
}

/// 排除 WSL（`\\wsl$` / `\\wsl.localhost`）与 WebDAV（`server@ssl` / `server@80`）。
fn smb_server_name(server: &str) -> Option<String> {
    let lowered = server.to_ascii_lowercase();
    if lowered == "wsl$" || lowered == "wsl.localhost" || lowered.contains('@') {
        return None;
    }
    (!server.is_empty()).then(|| server.to_owned())
}

/// 盘符根：只有 SMB redirector 设备路径才探测；本地盘 / WebDAV / WinFsp 跳过。
#[cfg(windows)]
fn smb_server_from_drive(letter: u8) -> Option<String> {
    use windows_sys::Win32::Storage::FileSystem::QueryDosDeviceW;

    let root = format!("{}:", letter as char);
    let wide: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
    let mut buffer = vec![0u16; 512];
    // SAFETY: 两个缓冲区都以 NUL 结尾且在调用期间存活；QueryDosDeviceW 只写 buffer。
    let written =
        unsafe { QueryDosDeviceW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };
    if written == 0 {
        return None;
    }
    let device = String::from_utf16_lossy(&buffer[..written as usize]);
    if !device.to_ascii_lowercase().contains("lanmanredirector") {
        return None;
    }
    // 形如 \Device\LanmanRedirector\;Z:000000000000abcd\server\share，
    // 也可能经 Mup 转发：\Device\Mup\;LanmanRedirector\server\share。
    // 跳过 session 段（以 ';' 开头）后第一个非空段就是服务器名。
    device
        .split('\\')
        .filter(|part| !part.is_empty() && !part.starts_with(';'))
        .find(|part| {
            let upper = part.to_ascii_uppercase();
            upper != "DEVICE" && upper != "MUP" && upper != "LANMANREDIRECTOR"
        })
        .map(str::to_owned)
}

#[cfg(not(windows))]
fn smb_server_from_drive(_letter: u8) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn wsl_and_webdav_server_names_are_not_probed() {
        for server in ["wsl$", "WSL$", "wsl.localhost", "nas@SSL", "nas@80"] {
            assert_eq!(smb_server_name(server), None, "{server} 不该探测");
        }
        assert_eq!(
            smb_server_name("nas"),
            Some("nas".to_owned()),
            "普通 SMB 服务器名照常探测"
        );
    }

    #[test]
    fn unc_root_yields_its_server_name() {
        let target = roots::target_from_path(std::path::Path::new(r"\\nas\share\sub"))
            .expect("UNC 路径必须可解析");
        assert_eq!(smb_server(&target), Some("nas".to_owned()));
    }

    #[test]
    fn local_drive_is_not_probed() {
        let target = DirTarget {
            root_id: "drive-z".to_owned(),
            segments: vec![],
        };
        // 测试机一般没有 Z: 映射；即使有，也不是 SMB redirector 就放行。
        let outcome = probe_target(&target, &NetProbeCache::default());
        assert_ne!(outcome, ProbeOutcome::ServerSilent, "本地盘不能被误判静默");
    }

    #[test]
    fn reachable_port_is_detected() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("测试端口可绑定");
        let port = listener.local_addr().expect("端口地址可读").port();
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let outcome = probe_ports(&[addr], &[port], Instant::now() + Duration::from_secs(2));
        assert_eq!(outcome, ProbeOutcome::Reachable);
    }

    #[test]
    fn closed_port_is_silent_within_budget() {
        let busy = TcpListener::bind("127.0.0.1:0").expect("测试端口可绑定");
        let port = busy.local_addr().expect("端口地址可读").port();
        drop(busy); // 端口已关闭
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let started = Instant::now();
        let outcome = probe_ports(&[addr], &[port], started + PROBE_BUDGET);
        assert_eq!(outcome, ProbeOutcome::ServerSilent);
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "绝不能等 Windows 默认的 ~21s 超时；探测预算本身 ≤2s，留调度余量"
        );
    }

    #[test]
    fn resolution_over_budget_is_abandoned() {
        let started = Instant::now();
        let addrs = resolve_addrs("localhost", Duration::ZERO);
        assert!(addrs.is_empty(), "零预算下必须放弃解析结果");
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "限时机制必须即时放弃挂起的解析"
        );
    }

    #[test]
    fn cache_uses_different_ttl_for_silent_and_reachable() {
        let cache = NetProbeCache::default();
        let now = Instant::now();
        cache.put("nas", ProbeOutcome::ServerSilent);
        cache.put("other", ProbeOutcome::Reachable);
        assert_eq!(cache.get("NAS", now), Some(ProbeOutcome::ServerSilent));
        assert_eq!(cache.get("other", now), Some(ProbeOutcome::Reachable));
        assert_eq!(
            cache.get("nas", now + SILENT_CACHE_TTL + Duration::from_millis(1)),
            None,
            "静默结果 5s 后过期"
        );
        assert_eq!(
            cache.get("other", now + SILENT_CACHE_TTL + Duration::from_millis(1)),
            Some(ProbeOutcome::Reachable),
            "成功结果 60s 内仍有效"
        );
    }
}
