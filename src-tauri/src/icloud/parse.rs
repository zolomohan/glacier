//! Turns what IMAP hands over into the same `Message` Gmail's API gives, so
//! nothing past this point knows the difference.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use mailparse::{MailHeaderMap, ParsedMail};
use sha2::{Digest, Sha256};

use crate::gmail::{Body, Header, Message, Payload};

/// The headers the app sorts mail by, plus what the preview and the thread
/// are worked out from.
pub const HEADERS: &str = "FROM TO CC SUBJECT DATE LIST-ID LIST-UNSUBSCRIBE MESSAGE-ID REFERENCES IN-REPLY-TO \
CONTENT-TYPE CONTENT-TRANSFER-ENCODING";

const SNIPPET_CHARS: usize = 200;

fn hashed(prefix: &str, what: &str) -> String {
    let digest = Sha256::digest(what.as_bytes());
    let hex: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("{prefix}{hex}")
}

/// A decoded header. An encoded word can decode to a line break, which would
/// start a header of the sender's choosing once it's quoted in a reply.
fn header(h: &mailparse::MailHeader) -> Header {
    let value = h.get_value().chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    Header { name: h.get_key(), value }
}

/// Splits a header block into decoded name/value pairs.
pub fn headers(raw: &[u8]) -> Vec<Header> {
    // A block without its closing blank line makes the parser drop the end.
    let mut raw = raw.to_vec();
    raw.extend_from_slice(b"\r\n\r\n");
    mailparse::parse_headers(&raw)
        .map(|(hs, _)| hs.iter().map(header).collect())
        .unwrap_or_default()
}

fn get<'a>(headers: &'a [Header], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.trim())
        .filter(|v| !v.is_empty())
}

/// The id the app knows a message by.
///
/// IMAP numbers messages per folder and renumbers them on every move, so the
/// id comes from the message's own Message-ID, which survives a move, a
/// renumbering, and a re-import. The few with none are told apart by what they
/// say and when they came.
pub fn message_id(headers: &[Header], received_at: i64) -> String {
    match get(headers, "Message-ID") {
        Some(id) => hashed("ic", id),
        None => {
            let part = |n| get(headers, n).unwrap_or("");
            hashed("ic", &format!("{}\n{}\n{}\n{received_at}", part("From"), part("Date"), part("Subject")))
        }
    }
}

/// The conversation, by the message that started it.
fn thread_id(headers: &[Header], id: &str) -> String {
    let first = |v: &str| v.split_whitespace().next().map(str::to_string);
    get(headers, "References")
        .and_then(first)
        .or_else(|| get(headers, "In-Reply-To").and_then(first))
        .or_else(|| get(headers, "Message-ID").map(str::to_string))
        .map(|root| hashed("it", &root))
        .unwrap_or_else(|| id.to_string())
}

/// A message as the sync sees it: headers, and a preview from the first
/// stretch of the body.
pub fn metadata(raw_headers: &[u8], text: &[u8], received_at: i64, labels: Vec<String>) -> Message {
    let headers = headers(raw_headers);
    let id = message_id(&headers, received_at);
    Message {
        thread_id: thread_id(&headers, &id),
        snippet: snippet(&headers, text),
        id,
        label_ids: labels,
        internal_date: Some(received_at.to_string()),
        payload: Some(Payload { headers, ..Default::default() }),
    }
}

/// The whole message, body and attachments, in the shape of Gmail's "full".
pub fn full(id: &str, raw: &[u8], received_at: i64, labels: Vec<String>) -> anyhow::Result<Message> {
    let mail = mailparse::parse_mail(raw)?;
    let headers: Vec<Header> = mail.headers.iter().map(header).collect();
    let snippet = first_text(&mail).map(|t| squeeze(&t)).unwrap_or_default();
    let mut payload = part(&mail, "");
    payload.headers = headers;
    Ok(Message {
        thread_id: thread_id(&payload.headers, id),
        id: id.to_string(),
        label_ids: labels,
        snippet,
        internal_date: Some(received_at.to_string()),
        payload: Some(payload),
    })
}

fn is_text(m: &ParsedMail) -> bool {
    m.ctype.mimetype == "text/plain" || m.ctype.mimetype == "text/html"
}

fn filename(m: &ParsedMail) -> Option<String> {
    let disposition = m.get_content_disposition();
    disposition
        .params
        .get("filename")
        .or_else(|| m.ctype.params.get("name"))
        .cloned()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| {
            // Something to open it by: a forwarded email, a nameless picture.
            let attached = disposition.disposition == mailparse::DispositionType::Attachment;
            match m.ctype.mimetype.as_str() {
                "message/rfc822" => Some("message.eml".into()),
                t if attached => Some(format!("attachment.{}", t.rsplit('/').next().unwrap_or("bin"))),
                _ => None,
            }
        })
}

/// One MIME part. Numbered "0", "1", "1.0" the way Gmail does, except that
/// here a message that is a single part is "0" too, so a bare PDF can be
/// opened.
fn part(m: &ParsedMail, id: &str) -> Payload {
    let name = filename(m);
    let multipart = !m.subparts.is_empty();
    let body = (!multipart).then(|| {
        // Text goes over as UTF-8 whatever it was sent in; a file is untouched.
        let bytes = if is_text(m) && name.is_none() {
            m.get_body().map(String::into_bytes).or_else(|_| m.get_body_raw())
        } else {
            m.get_body_raw()
        }
        .unwrap_or_default();
        Body { size: Some(bytes.len() as i64), data: Some(URL_SAFE_NO_PAD.encode(bytes)), attachment_id: None }
    });
    Payload {
        part_id: Some(if id.is_empty() && !multipart { "0".into() } else { id.to_string() }),
        filename: name,
        headers: Vec::new(),
        mime_type: Some(m.ctype.mimetype.clone()),
        body,
        parts: m
            .subparts
            .iter()
            .enumerate()
            .map(|(i, p)| part(p, &if id.is_empty() { i.to_string() } else { format!("{id}.{i}") }))
            .collect(),
    }
}

/// A text part's words, coping with a body that was cut off mid-way.
fn text_of(m: &ParsedMail) -> Option<String> {
    if let Ok(t) = m.get_body() {
        return Some(t);
    }
    let mailparse::body::Body::Base64(b) = m.get_body_encoded() else {
        return None;
    };
    let mut clean: Vec<u8> = b.get_raw().iter().copied().filter(|c| !c.is_ascii_whitespace()).collect();
    clean.truncate(clean.len() / 4 * 4);
    STANDARD.decode(clean).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

fn first_text(m: &ParsedMail) -> Option<String> {
    fn find(m: &ParsedMail, want: &str) -> Option<String> {
        if m.subparts.is_empty() {
            if m.ctype.mimetype != want || filename(m).is_some() {
                return None;
            }
            let t = text_of(m)?;
            let t = if want == "text/html" { readable(&t) } else { t };
            return Some(t).filter(|t| !t.trim().is_empty());
        }
        m.subparts.iter().find_map(|p| find(p, want))
    }
    find(m, "text/plain").or_else(|| find(m, "text/html"))
}

/// HTML to text, without the comments and half-tags a cut-off body ends in.
fn readable(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        rest = match rest[start..].find("-->") {
            Some(end) => &rest[start + end + 3..],
            None => "",
        };
    }
    out.push_str(rest);
    crate::chat::html_to_text(&out)
}

fn squeeze(text: &str) -> String {
    text.split_whitespace()
        // Padding senders use to push the preview along.
        .map(|w| w.trim_matches(|c| matches!(c, '\u{200b}'..='\u{200f}' | '\u{034f}' | '\u{feff}' | '\u{00ad}' | '\u{2060}')))
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(SNIPPET_CHARS)
        .collect()
}

/// A preview, from the first few kilobytes of the body.
fn snippet(headers: &[Header], text: &[u8]) -> String {
    let mut raw = Vec::new();
    for name in ["Content-Type", "Content-Transfer-Encoding"] {
        if let Some(v) = get(headers, name) {
            raw.extend_from_slice(format!("{name}: {v}\r\n").as_bytes());
        }
    }
    raw.extend_from_slice(b"\r\n");
    raw.extend_from_slice(text);
    mailparse::parse_mail(&raw)
        .ok()
        .and_then(|m| first_text(&m))
        .map(|t| squeeze(&t))
        .unwrap_or_default()
}

/// Makes the reply the app writes fit to hand to a mail server.
///
/// Gmail's API fills in what's missing; SMTP sends exactly what it is given.
/// So this adds a date and an id, encodes the subject, and wraps the body so
/// no line is too long and no byte is past ASCII.
pub fn outgoing(raw: &str, domain: &str) -> String {
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw, ""));
    let mut out = String::new();
    for line in head.split("\r\n").filter(|l| !l.is_empty()) {
        // No header may carry a stray line break into the next.
        let line: String = line.chars().filter(|c| *c != '\n' && *c != '\r').collect();
        match line.split_once(':') {
            Some((name, value)) if !value.is_ascii() => {
                out.push_str(&format!("{name}: {}\r\n", encoded_words(value.trim())))
            }
            _ => {
                out.push_str(&line);
                out.push_str("\r\n");
            }
        }
    }
    out.push_str(&format!("Date: {}\r\n", chrono::Local::now().to_rfc2822()));
    out.push_str(&format!("Message-ID: <{:032x}@{domain}>\r\n", rand::random::<u128>()));
    out.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    let encoded = STANDARD.encode(body);
    for chunk in encoded.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push_str("\r\n");
    }
    out
}

/// RFC 2047 words, each short enough for its 75 characters.
fn encoded_words(text: &str) -> String {
    let mut words = Vec::new();
    let mut run = String::new();
    for c in text.chars() {
        if run.len() + c.len_utf8() > 42 {
            words.push(std::mem::take(&mut run));
        }
        run.push(c);
    }
    words.push(run);
    words
        .iter()
        .map(|w| format!("=?UTF-8?B?{}?=", STANDARD.encode(w)))
        .collect::<Vec<_>>()
        .join("\r\n ")
}

/// Every address in a message's To and Cc, for the envelope.
pub fn recipients(raw: &str) -> Vec<String> {
    let Ok((hs, _)) = mailparse::parse_headers(raw.as_bytes()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for name in ["To", "Cc"] {
        for value in hs.get_all_values(name) {
            out.extend(crate::gmail::headers::parse_address_list(&value).into_iter().map(|a| a.email));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIXED: &str = "From: =?UTF-8?B?w4lsb8OvIE1hcnRpbg==?= <eloi@example.fr>\r\n\
Subject: =?UTF-8?Q?Votre_billet_=E2=9C=88?=\r\n\
Message-ID: <b@example.fr>\r\n\
References: <a@example.fr> <x@example.fr>\r\n\
Content-Type: multipart/mixed; boundary=\"B\"\r\n\r\n\
--B\r\nContent-Type: multipart/alternative; boundary=\"C\"\r\n\r\n\
--C\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nVoil=E0 le billet.\r\n\
--C\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Voilà le billet.</p>\r\n--C--\r\n\
--B\r\nContent-Type: application/pdf; name=\"billet.pdf\"\r\nContent-Disposition: attachment; filename=\"billet.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQ=\r\n--B--\r\n";

    #[test]
    fn a_full_message_reads_like_gmails() {
        let m = full("icx", MIXED.as_bytes(), 5, vec![]).unwrap();
        assert_eq!(m.subject(), Some("Votre billet ✈"));
        assert_eq!(m.from_address().unwrap().display_name.as_deref(), Some("Éloï Martin"));
        assert_eq!(crate::commands::extract_part(&m, "text/plain").unwrap().trim(), "Voilà le billet.");
        assert!(crate::commands::extract_part(&m, "text/html").unwrap().contains("Voilà"));
        let a = m.attachments();
        assert_eq!((a.len(), a[0].filename.as_str(), a[0].size, a[0].part.as_str()), (1, "billet.pdf", 8, "1"));
        assert_eq!(m.snippet, "Voilà le billet.");
    }

    #[test]
    fn the_id_is_the_same_from_headers_alone_and_threads_by_the_first_message() {
        let head = MIXED.split("\r\n\r\n").next().unwrap();
        let m = metadata(head.as_bytes(), b"", 5, vec![]);
        let again = metadata(head.as_bytes(), b"", 99, vec![]);
        assert_eq!(m.id, again.id);
        let first = metadata(b"Message-ID: <a@example.fr>\r\n", b"", 1, vec![]);
        assert_eq!(m.thread_id, first.thread_id);
        assert_ne!(m.id, first.id);
    }

    #[test]
    fn a_header_cannot_smuggle_in_another() {
        let h = headers(b"Subject: =?UTF-8?Q?Hi=0D=0ABcc:_spy@example.com?=\r\n");
        assert_eq!(h.len(), 1);
        assert!(!h[0].value.contains(['\r', '\n']));
    }

    #[test]
    fn a_preview_survives_being_cut_off() {
        let head = b"Content-Type: multipart/alternative; boundary=\"C\"\r\n";
        let long = "Your parcel is on its way. ".repeat(20);
        let b64 = STANDARD.encode(&long);
        let body = format!("--C\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}", &b64[..301]);
        let m = metadata(head, body.as_bytes(), 1, vec![]);
        assert!(m.snippet.starts_with("Your parcel is on its way."), "{}", m.snippet);
        // HTML that stops inside its own stylesheet shows nothing, not CSS.
        let m = metadata(b"Content-Type: text/html\r\n", b"<html><head><style>p{color:red", 1, vec![]);
        assert_eq!(m.snippet, "");
        let m = metadata(b"Content-Type: text/html\r\n", b"<!-- x > y --><p>Hi&nbsp;there</p>", 1, vec![]);
        assert_eq!(m.snippet, "Hi there");
    }

    #[test]
    fn a_reply_is_made_fit_for_smtp() {
        let raw = "To: a@example.com\r\nFrom: me@icloud.com\r\nSubject: Re: Été à Zürich\r\nMIME-Version: 1.0\r\n\
Content-Type: text/plain; charset=UTF-8\r\n\r\nÀ bientôt\nRaj";
        let sent = outgoing(raw, "icloud.com");
        assert!(sent.is_ascii());
        assert!(sent.lines().all(|l| l.len() <= 78));
        let back = full("x", sent.as_bytes(), 0, vec![]).unwrap();
        assert_eq!(back.subject(), Some("Re: Été à Zürich"));
        assert_eq!(crate::commands::extract_part(&back, "text/plain").unwrap(), "À bientôt\nRaj");
        assert!(back.header("Date").is_some() && back.header("Message-ID").is_some());
        assert_eq!(recipients(raw), ["a@example.com"]);
    }
}
