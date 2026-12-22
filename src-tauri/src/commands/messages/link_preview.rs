use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use reqwest::redirect::Policy;
use reqwest::Url;
use tauri::State;

use crate::commands::{AppError, AppState, LinkPreviewDto};
use crate::crypto::aead::{validate_link_preview, LinkPreviewMetadata};

const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_REDIRECTS: usize = 3;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(3);

pub fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        // CGNAT 100.64.0.0/10
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        // IETF protocol assignments 192.0.0.0/24
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        // Benchmarking 198.18.0.0/15
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
        // Reserved 240.0.0.0/4
        || octets[0] >= 240
}

pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ipv4(mapped);
            }
            let segments = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                // NAT64 well-known prefix 64:ff9b::/96
                || (segments[0] == 0x0064
                    && segments[1] == 0xff9b
                    && segments[2..6] == [0, 0, 0, 0])
                // 6to4 2002::/16
                || segments[0] == 0x2002
                // Teredo 2001:0000::/32
                || (segments[0] == 0x2001 && segments[1] == 0x0000)
                // Deprecated site-local fec0::/10
                || (segments[0] & 0xffc0) == 0xfec0
                // Deprecated IPv4-compatible ::/96
                || segments[0..6] == [0; 6]
        }
    }
}

pub fn validate_preview_url(raw: &str) -> Option<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return None;
    }
    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_forbidden_ip(ip) {
            return None;
        }
    }
    Some(parsed)
}

pub fn extract_first_http_url(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            let cleaned = token.trim_end_matches(['.', ',', ';', ':', '!', '?', ')', ']', '}']);
            if validate_preview_url(cleaned).is_some() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let entity = &after[..semi];
                let decoded: Option<char> = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" | "#39" | "#x27" | "#X27" => Some('\''),
                    "nbsp" => Some(' '),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => {
                        entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn clean_text_field(raw: &str, max_chars: usize) -> Option<String> {
    let decoded = decode_html_entities(raw);
    let collapsed = decoded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let no_ctrl: String = collapsed.chars().filter(|c| !c.is_control()).collect();
    let trimmed = no_ctrl.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(max_chars).collect();
    let final_trimmed = truncated.trim().to_string();
    if final_trimmed.is_empty() {
        None
    } else {
        Some(final_trimmed)
    }
}

fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{attr_name}=");
    let mut search_from = 0usize;
    while let Some(pos) = lower[search_from..].find(&needle) {
        let abs = search_from + pos;
        let boundary_ok = abs == 0 || lower.as_bytes()[abs - 1].is_ascii_whitespace();
        if !boundary_ok {
            search_from = abs + needle.len();
            continue;
        }
        let val_start = abs + needle.len();
        let bytes = tag.as_bytes();
        if val_start >= bytes.len() {
            return None;
        }
        let quote = bytes[val_start];
        if quote == b'"' || quote == b'\'' {
            if let Some(end_rel) = tag[val_start + 1..].find(quote as char) {
                return Some(tag[val_start + 1..val_start + 1 + end_rel].to_string());
            }
            return None;
        } else {
            let end = tag[val_start..]
                .find(|c: char| c.is_ascii_whitespace() || c == '>')
                .map(|r| val_start + r)
                .unwrap_or(tag.len());
            return Some(tag[val_start..end].to_string());
        }
    }
    None
}

pub fn parse_html_link_preview(url: &str, html_bytes: &[u8]) -> Option<LinkPreviewMetadata> {
    let slice = &html_bytes[..html_bytes.len().min(MAX_PREVIEW_BYTES)];
    let html = String::from_utf8_lossy(slice);
    let lower = html.to_ascii_lowercase();
    let head_slice = if let Some(end_head) = lower.find("</head>") {
        &html[..end_head]
    } else {
        &html[..]
    };
    let head_lower = head_slice.to_ascii_lowercase();

    let mut og_title: Option<String> = None;
    let mut twitter_title: Option<String> = None;
    let mut og_desc: Option<String> = None;
    let mut twitter_desc: Option<String> = None;
    let mut meta_desc: Option<String> = None;
    let mut og_site_name: Option<String> = None;

    let mut pos = 0usize;
    while let Some(rel) = head_lower[pos..].find("<meta") {
        let start = pos + rel;
        let Some(end_rel) = head_slice[start..].find('>') else {
            break;
        };
        let tag = &head_slice[start..=start + end_rel];
        let key = extract_attr(tag, "property")
            .or_else(|| extract_attr(tag, "name"))
            .map(|s| s.trim().to_ascii_lowercase());
        if let (Some(k), Some(content)) = (key, extract_attr(tag, "content")) {
            match k.as_str() {
                "og:title" if og_title.is_none() => og_title = clean_text_field(&content, 200),
                "twitter:title" if twitter_title.is_none() => {
                    twitter_title = clean_text_field(&content, 200)
                }
                "og:description" if og_desc.is_none() => og_desc = clean_text_field(&content, 300),
                "twitter:description" if twitter_desc.is_none() => {
                    twitter_desc = clean_text_field(&content, 300)
                }
                "description" if meta_desc.is_none() => meta_desc = clean_text_field(&content, 300),
                "og:site_name" if og_site_name.is_none() => {
                    og_site_name = clean_text_field(&content, 100)
                }
                _ => {}
            }
        }
        pos = start + end_rel + 1;
    }

    let html_title = if let Some(open_start) = head_lower.find("<title") {
        if let Some(gt_rel) = head_slice[open_start..].find('>') {
            let content_start = open_start + gt_rel + 1;
            head_lower[content_start..]
                .find("</title>")
                .and_then(|close_rel| clean_text_field(&head_slice[content_start..content_start + close_rel], 200))
        } else {
            None
        }
    } else {
        None
    };

    let title = og_title.or(twitter_title).or(html_title)?;
    let description = og_desc.or(twitter_desc).or(meta_desc);
    let meta = LinkPreviewMetadata {
        url: url.trim().to_string(),
        title,
        description,
        site_name: og_site_name,
    };
    if validate_link_preview(&meta) {
        Some(meta)
    } else {
        None
    }
}

async fn resolve_and_validate_host(url: &Url) -> Option<(String, Vec<SocketAddr>)> {
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_forbidden_ip(ip) {
            return None;
        }
        return Some((host.to_string(), vec![SocketAddr::new(ip, port)]));
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host_unbracketed, port))
        .await
        .ok()?
        .collect();
    if addrs.is_empty() || addrs.iter().any(|addr| is_forbidden_ip(addr.ip())) {
        return None;
    }
    Some((host.to_string(), addrs))
}

pub async fn fetch_link_preview_safe(raw_url: &str) -> Option<LinkPreviewMetadata> {
    let deadline = Instant::now() + TOTAL_TIMEOUT;
    let mut current_url = validate_preview_url(raw_url)?;

    for hop in 0..=MAX_REDIRECTS {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        if remaining.is_zero() {
            return None;
        }

        let (host, addrs) = tokio::time::timeout(remaining, resolve_and_validate_host(&current_url))
            .await
            .ok()??;

        let remaining = deadline.checked_duration_since(Instant::now())?;
        if remaining.is_zero() {
            return None;
        }

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(remaining)
            .resolve_to_addrs(&host, &addrs)
            .build()
            .ok()?;

        let mut resp = client
            .get(current_url.clone())
            .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml")
            .header(reqwest::header::USER_AGENT, "ZahooLinkPreview/1.0")
            .send()
            .await
            .ok()?;

        let status = resp.status();
        if status.is_redirection() {
            if hop == MAX_REDIRECTS {
                return None;
            }
            let loc = resp.headers().get(reqwest::header::LOCATION)?.to_str().ok()?;
            let next_url = current_url.join(loc).ok()?;
            current_url = validate_preview_url(next_url.as_str())?;
            continue;
        }

        if !status.is_success() {
            return None;
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !content_type.contains("text/html") && !content_type.contains("application/xhtml+xml") {
            return None;
        }

        let mut buf = Vec::with_capacity(16 * 1024);
        while buf.len() < MAX_PREVIEW_BYTES {
            let remaining = deadline.checked_duration_since(Instant::now())?;
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, resp.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    let take = (MAX_PREVIEW_BYTES - buf.len()).min(chunk.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if buf.len() >= MAX_PREVIEW_BYTES {
                        break;
                    }
                }
                _ => break,
            }
        }

        return parse_html_link_preview(raw_url.trim(), &buf);
    }

    None
}

pub fn to_link_preview_dto(lp: LinkPreviewMetadata) -> LinkPreviewDto {
    LinkPreviewDto {
        url: lp.url,
        title: lp.title,
        description: lp.description,
        site_name: lp.site_name,
    }
}

pub fn from_link_preview_dto(dto: LinkPreviewDto) -> Option<LinkPreviewMetadata> {
    let lp = LinkPreviewMetadata {
        url: dto.url,
        title: dto.title,
        description: dto.description,
        site_name: dto.site_name,
    };
    if validate_link_preview(&lp) {
        Some(lp)
    } else {
        None
    }
}

pub async fn link_preview_fetch_core(
    state: &AppState,
    url: &str,
) -> Result<Option<LinkPreviewDto>, AppError> {
    state.ensure_active_session().await?;
    let enabled = state
        .preferences
        .lock()
        .expect("preferences mutex")
        .generate_link_previews;
    if !enabled {
        return Ok(None);
    }
    Ok(fetch_link_preview_safe(url).await.map(to_link_preview_dto))
}

#[tauri::command]
pub async fn link_preview_fetch(
    state: State<'_, AppState>,
    url: String,
) -> Result<Option<LinkPreviewDto>, AppError> {
    link_preview_fetch_core(&state, &url).await
}
