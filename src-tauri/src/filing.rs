//! Claude's filing: which folder, and which subfolder, each email belongs in
//! ("Receipts/Uber", "Travel/Flights"). Triage decides whether mail is
//! important or junk; filing gives the mail that is kept a place, so it can be
//! found later by what it is.
//!
//! Filing only labels. Mail in the inbox stays there, mail in Archive stays
//! there; it gains a folder, never loses anything. Like triage, only headers
//! and Gmail's snippet are sent, and the request, the answer and the clean-up
//! of folder names are pure functions with tests.

use std::time::Duration;

use futures::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::ai::{self, Credential};
use crate::gmail::JUNK_PREFIX;

/// Messages per request.
pub const BATCH_SIZE: usize = 40;
const CONCURRENCY: usize = 3;
/// Deepest a folder Claude makes may go: "Receipts/Uber", not deeper.
const MAX_DEPTH: usize = 2;

#[derive(Debug, Clone, Default)]
pub struct FilingInput {
    pub id: String,
    pub sender_name: Option<String>,
    pub sender_email: String,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    /// Whether it still needs a folder. When false, only whether it is a
    /// transaction is being asked.
    pub needs_folder: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Filing {
    pub id: String,
    /// "Parent/Child", or None when the email is better left unfiled.
    pub folder: Option<String>,
    /// Which of `TRANSACTION_KINDS` it is, if it is a transaction.
    #[serde(default)]
    pub transaction: Option<String>,
}

/// The section transactions are sorted into, apart from every other folder.
pub const TRANSACTIONS: &str = "Transactions";
/// Its subfolders, in the order the sidebar shows them.
pub const TRANSACTION_KINDS: &[&str] = &["UPI", "Debit Cards", "Credit Cards", "Bank Transfers", "Others"];

impl Filing {
    /// The Transactions subfolder this goes in, if any.
    pub fn transaction_folder(&self) -> Option<String> {
        let t = self.transaction.as_deref()?;
        let kind = TRANSACTION_KINDS.iter().find(|k| k.eq_ignore_ascii_case(t.trim())).copied().unwrap_or("Others");
        Some(format!("{TRANSACTIONS}/{kind}"))
    }
}

const INSTRUCTIONS: &str = "\
You file one person's email into folders and subfolders, so they can find any email later by what it is.

For each message, give the folder path it belongs in, as \"Folder/Subfolder\":
- The folder is the kind of mail: Receipts, Orders, Travel, Bills, Banking, Investments, Insurance, Health, Work, Education, Government, Housing, Accounts, Events, Subscriptions, and so on.
- The subfolder is who it is from or what it is about, usually the company or service: Receipts/Uber, Receipts/Rapido, Receipts/Swiggy, Travel/IndiGo, Banking/HDFC, Orders/Amazon.
- A folder on its own (no subfolder) is fine when a subfolder would hold only a mixed bag, e.g. Work.
- Reuse the person's existing folders whenever one fits, spelled exactly as listed. Only make a new folder when nothing fits, and keep the set small and consistent: one Receipts folder, not Receipts and Payments and Invoices.
- Use the company's everyday name in Title Case (Uber, not uber.com or UBER INDIA SYSTEMS PVT LTD). Never put a person's own name in a folder.
- A personal conversation with a real person (a friend, family, a one-off email to them) gets null: it is not filed.
- Never use a folder under Junk/ or Transactions/; those are sorted separately.

Separately, set transaction when the email is about one specific payment or movement of the person's money, and null otherwise:
- UPI: a UPI payment sent or received (GPay, PhonePe, Paytm, BHIM, a bank's UPI alert).
- Debit Cards: a debit card spend, withdrawal or refund.
- Credit Cards: a credit card spend, refund or payment towards the card.
- Bank Transfers: NEFT, IMPS, RTGS or account-to-account transfers, salary credits, account debits and credits.
- Others: any other money movement: wallet payments, auto-debits, EMIs, net banking payments, payment receipts that don't say how they were paid.
Offers, statements, bills that aren't paid yet and marketing about cards or loans are not transactions. A transaction still gets its usual folder too.
Some messages say \"folder: already filed\": for those, only transaction matters; set folder to null.

Answer for every message, with its id.";

pub fn system_prompt(existing: &[String]) -> String {
    let mut out = INSTRUCTIONS.to_string();
    let own: Vec<&String> = existing.iter().filter(|f| !is_junk(f)).collect();
    if own.is_empty() {
        out.push_str("\n\nThe person has no folders yet.");
    } else {
        out.push_str("\n\nThe person's folders now:\n");
        for f in own {
            out.push_str(&format!("- {f}\n"));
        }
    }
    out
}

pub fn user_content(inputs: &[FilingInput]) -> String {
    let rows: Vec<Value> = inputs
        .iter()
        .map(|m| {
            json!({
                "id": m.id,
                "from": match &m.sender_name {
                    Some(name) if !name.trim().is_empty() => format!("{name} <{}>", m.sender_email),
                    _ => m.sender_email.clone(),
                },
                "subject": m.subject.clone().unwrap_or_default(),
                "snippet": m.snippet.clone().unwrap_or_default(),
                "folder": if m.needs_folder { Value::Null } else { json!("already filed") },
            })
        })
        .collect();
    format!(
        "File these {} messages:\n{}",
        inputs.len(),
        serde_json::to_string_pretty(&rows).unwrap_or_default()
    )
}

pub fn output_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["results"],
        "properties": {
            "results": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "folder", "transaction"],
                    "properties": {
                        "id": { "type": "string" },
                        "folder": { "anyOf": [{ "type": "string" }, { "type": "null" }] },
                        "transaction": { "anyOf": [{ "type": "string", "enum": TRANSACTION_KINDS }, { "type": "null" }] },
                    },
                },
            },
        },
    })
}

pub fn request_body(model: &str, inputs: &[FilingInput], existing: &[String]) -> Value {
    let mut body = json!({
        "model": model,
        "max_tokens": 16000,
        "thinking": { "type": "adaptive" },
        "output_config": {
            "effort": "low",
            "format": { "type": "json_schema", "schema": output_schema() },
        },
        "system": [{
            "type": "text",
            "text": system_prompt(existing),
            "cache_control": { "type": "ephemeral" },
        }],
        "messages": [{ "role": "user", "content": user_content(inputs) }],
    });
    if ai::supports_fallbacks(model) {
        body["fallbacks"] = json!("default");
    }
    body
}

pub fn is_junk(name: &str) -> bool {
    name == "Junk" || name.starts_with(JUNK_PREFIX)
}

/// Cleans a folder path Claude gave: trims each part, drops empty ones, caps
/// the depth, refuses Junk and system-looking names, and reuses the spelling
/// of an existing folder that differs only in case.
pub fn clean_path(raw: &str, existing: &[String]) -> Option<String> {
    let parts: Vec<String> = raw
        .split('/')
        .map(|p| p.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|p| !p.is_empty())
        .take(MAX_DEPTH)
        .collect();
    if parts.is_empty() || parts.iter().any(|p| p.len() > 60) {
        return None;
    }
    let path = parts.join("/");
    let upper = path.to_ascii_uppercase();
    if is_junk(&path)
        || upper.starts_with("JUNK")
        || ["INBOX", "SENT", "TRASH", "SPAM", "DRAFT", "DRAFTS", "STARRED", "IMPORTANT", "UNREAD", "GLACIER", "CODES", "TRANSACTIONS"]
            .contains(&parts[0].to_ascii_uppercase().as_str())
    {
        return None;
    }
    Some(
        existing
            .iter()
            .find(|e| e.eq_ignore_ascii_case(&path))
            .cloned()
            .unwrap_or(path),
    )
}

/// Every folder a path needs, parent first: "Receipts/Uber" needs "Receipts"
/// and "Receipts/Uber", so Gmail shows one nested under the other.
pub fn with_parents(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path.split('/').collect();
    (1..=parts.len()).map(|n| parts[..n].join("/")).collect()
}

pub fn parse_response(resp: &Value, asked: &[FilingInput]) -> Result<Vec<Filing>, String> {
    if resp["stop_reason"] == "refusal" {
        return Err("Claude declined to file this batch.".into());
    }
    let text = resp["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect::<String>();
    if text.trim().is_empty() {
        return Err("Claude's answer was empty.".into());
    }
    #[derive(Deserialize)]
    struct Out {
        results: Vec<Filing>,
    }
    let out: Out =
        serde_json::from_str(&text).map_err(|e| format!("Couldn't read Claude's answer: {e}"))?;
    Ok(out
        .results
        .into_iter()
        .filter(|f| asked.iter().any(|a| a.id == f.id))
        .collect())
}

async fn file_batch(
    client: &reqwest::Client,
    cred: &Credential,
    model: &str,
    inputs: &[FilingInput],
    existing: &[String],
) -> Result<Vec<Filing>, String> {
    let body = request_body(model, inputs, existing);
    let betas: &[&str] = if ai::supports_fallbacks(model) { &[ai::FALLBACK_BETA] } else { &[] };
    let send = |body: &Value, betas: &[&str]| {
        ai::request(client, reqwest::Method::POST, "/v1/messages", cred, betas)
            .json(body)
            .send()
    };
    let mut resp = send(&body, betas)
        .await
        .map_err(|e| format!("Couldn't reach Claude: {e}"))?;
    if resp.status() == reqwest::StatusCode::BAD_REQUEST && !betas.is_empty() {
        let err = ai::api_error(resp).await;
        if !err.to_lowercase().contains("fallback") {
            return Err(err);
        }
        let mut plain = body.clone();
        if let Some(obj) = plain.as_object_mut() {
            obj.remove("fallbacks");
        }
        resp = send(&plain, &[])
            .await
            .map_err(|e| format!("Couldn't reach Claude: {e}"))?;
    }
    if !resp.status().is_success() {
        return Err(ai::api_error(resp).await);
    }
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    parse_response(&v, inputs)
}

/// Files everything given, a batch at a time. Batches run side by side, so
/// one can't see the folders another just made; `clean_path` folds case
/// differences into one folder afterwards. A failed batch is skipped and
/// tried again next sync; fails outright only when nothing got through.
pub async fn file(
    cred: &Credential,
    model: &str,
    inputs: Vec<FilingInput>,
    existing: &[String],
) -> Result<Vec<Filing>, String> {
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let client = ai::client(Duration::from_secs(5 * 60))?;
    let batches: Vec<Vec<FilingInput>> = inputs.chunks(BATCH_SIZE).map(|c| c.to_vec()).collect();
    let results: Vec<Result<Vec<Filing>, String>> = stream::iter(batches)
        .map(|batch| {
            let client = &client;
            async move { file_batch(client, cred, model, &batch, existing).await }
        })
        .buffer_unordered(CONCURRENCY)
        .collect()
        .await;
    let mut out = Vec::new();
    let mut first_err = None;
    for r in results {
        match r {
            Ok(f) => out.extend(f),
            Err(e) => {
                tracing::warn!("filing batch failed: {e}");
                first_err.get_or_insert(e);
            }
        }
    }
    match first_err {
        Some(e) if out.is_empty() => Err(e),
        _ => Ok(out),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_cleaned_and_reuse_existing_spelling() {
        let existing = vec!["Receipts".to_string(), "Receipts/Uber".to_string()];
        assert_eq!(clean_path(" receipts / uber ", &existing).as_deref(), Some("Receipts/Uber"));
        assert_eq!(clean_path("Receipts/Swiggy", &existing).as_deref(), Some("Receipts/Swiggy"));
        assert_eq!(clean_path("Travel/Flights/IndiGo", &existing).as_deref(), Some("Travel/Flights"));
        assert_eq!(clean_path("Junk/Promotions", &existing), None);
        assert_eq!(clean_path("INBOX", &existing), None);
        assert_eq!(clean_path("Codes", &existing), None);
        assert_eq!(clean_path(" / ", &existing), None);
    }

    #[test]
    fn transactions_go_to_their_own_subfolder() {
        let f = |t: Option<&str>| Filing { id: "a".into(), folder: None, transaction: t.map(String::from) };
        assert_eq!(f(Some("upi")).transaction_folder().as_deref(), Some("Transactions/UPI"));
        assert_eq!(f(Some("Wire")).transaction_folder().as_deref(), Some("Transactions/Others"));
        assert_eq!(f(None).transaction_folder(), None);
        assert_eq!(clean_path("Transactions/UPI", &[]), None);
    }

    #[test]
    fn a_subfolder_brings_its_parent() {
        assert_eq!(with_parents("Receipts/Uber"), vec!["Receipts", "Receipts/Uber"]);
        assert_eq!(with_parents("Work"), vec!["Work"]);
    }

    #[test]
    fn the_prompt_lists_own_folders_not_junk() {
        let p = system_prompt(&["Receipts/Uber".into(), "Junk/Promotions".into()]);
        assert!(p.contains("- Receipts/Uber"));
        assert!(!p.contains("- Junk/Promotions"));
    }

    #[test]
    fn reads_the_structured_answer() {
        let asked = vec![FilingInput { id: "a".into(), ..Default::default() }];
        let resp = json!({
            "stop_reason": "end_turn",
            "content": [{ "type": "text", "text": r#"{"results":[
                {"id":"a","folder":"Receipts/Uber"},
                {"id":"zzz","folder":"Work"}
            ]}"# }]
        });
        let got = parse_response(&resp, &asked).unwrap();
        assert_eq!(got, vec![Filing { id: "a".into(), folder: Some("Receipts/Uber".into()), transaction: None }]);
    }
}
