//! What pgeon spends on Claude: the tokens each request used, what for, and
//! about what it cost.
//!
//! Every answer from the Messages API says how many tokens it took. Each is
//! kept as a row, priced at the day's list prices, and Settings adds them up.
//! It's pgeon's own tally, not the bill: the Anthropic Console has that.

use std::sync::{Arc, Mutex};

use rusqlite::params;
use serde::Serialize;
use serde_json::Value;

use crate::db::{now_ms, Db};

/// What a request to Claude was for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
    Chat,
    Sorting,
    Folders,
    Subjects,
}

impl Feature {
    pub fn as_str(self) -> &'static str {
        match self {
            Feature::Chat => "chat",
            Feature::Sorting => "sorting",
            Feature::Folders => "folders",
            Feature::Subjects => "subjects",
        }
    }
}

/// Dollars per million tokens. Cache writes are the five minute kind, the
/// only kind pgeon asks for.
struct Price {
    input: f64,
    cache_write: f64,
    cache_read: f64,
    output: f64,
}

const fn price(input: f64, cache_write: f64, cache_read: f64, output: f64) -> Price {
    Price { input, cache_write, cache_read, output }
}

/// A Haiku 5.5 prompt longer than this, cached parts included, costs more.
const HAIKU_LONG_PROMPT: i64 = 100_000;

/// List prices, from platform.claude.com/docs/en/about-claude/pricing. The
/// models Settings offers, and the ones a declined request may fall back to.
fn price_of(model: &str, prompt_tokens: i64) -> Option<Price> {
    Some(match model {
        "claude-haiku-5-5" if prompt_tokens > HAIKU_LONG_PROMPT => price(0.50, 0.625, 0.05, 2.50),
        "claude-haiku-5-5" => price(0.10, 0.125, 0.01, 0.50),
        "claude-sonnet-5-5" | "claude-sonnet-5-6" => price(2.0, 2.50, 0.10, 10.0),
        "claude-sonnet-5" => price(2.0, 2.50, 0.20, 10.0),
        "claude-opus-5-5" | "claude-opus-5-6" => price(4.0, 5.0, 0.20, 20.0),
        "claude-opus-5" | "claude-opus-4-8" => price(5.0, 6.25, 0.50, 25.0),
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq)]
struct Tokens {
    model: String,
    input: i64,
    cache_write: i64,
    cache_read: i64,
    output: i64,
    /// Declined before Claude wrote anything, which usually isn't billed.
    declined: bool,
}

impl Tokens {
    fn read(model: &str, usage: &Value, refused: bool) -> Tokens {
        let n = |field: &str| usage[field].as_i64().unwrap_or(0);
        let output = n("output_tokens");
        Tokens {
            model: model.to_string(),
            input: n("input_tokens"),
            cache_write: n("cache_creation_input_tokens"),
            cache_read: n("cache_read_input_tokens"),
            output,
            declined: refused && output == 0,
        }
    }

    /// In dollars, or nothing for a model with no known price.
    fn cost(&self) -> Option<f64> {
        if self.declined {
            return Some(0.0);
        }
        let p = price_of(&self.model, self.input + self.cache_write + self.cache_read)?;
        Some(
            (self.input as f64 * p.input
                + self.cache_write as f64 * p.cache_write
                + self.cache_read as f64 * p.cache_read
                + self.output as f64 * p.output)
                / 1_000_000.0,
        )
    }
}

/// Every attempt a response's `usage` accounts for. There is one, unless a
/// declined request was run again on another model: then `iterations` lists
/// them all, and the figures at the top cover only the last.
fn attempts(resp: &Value) -> Vec<Tokens> {
    let usage = &resp["usage"];
    if !usage.is_object() {
        return vec![];
    }
    let model = resp["model"].as_str().unwrap_or("unknown");
    let refused = resp["stop_reason"] == "refusal";
    match usage["iterations"].as_array() {
        Some(all) if !all.is_empty() => {
            let last = all.len() - 1;
            all.iter()
                .enumerate()
                .map(|(i, u)| Tokens::read(u["model"].as_str().unwrap_or(model), u, i < last || refused))
                .collect()
        }
        _ => vec![Tokens::read(model, usage, refused)],
    }
}

/// Writes down what each request made for one feature used.
#[derive(Clone)]
pub struct Meter {
    db: Arc<Mutex<Db>>,
    feature: Feature,
}

impl Meter {
    pub fn new(db: Arc<Mutex<Db>>, feature: Feature) -> Meter {
        Meter { db, feature }
    }

    /// Takes a Messages API response. Counting never gets in the way of the
    /// work: a row that can't be saved is logged and let go.
    pub fn record(&self, resp: &Value) {
        let attempts = attempts(resp);
        if attempts.is_empty() {
            return;
        }
        let db = self.db.lock().unwrap();
        for t in &attempts {
            if let Err(e) = insert(&db, now_ms(), self.feature, t) {
                tracing::warn!("couldn't record Claude usage: {e}");
            }
        }
    }
}

pub fn ensure_table(db: &Db) -> rusqlite::Result<()> {
    db.conn().execute_batch(
        "CREATE TABLE IF NOT EXISTS ai_usage (
             id          INTEGER PRIMARY KEY,
             at          INTEGER NOT NULL,
             feature     TEXT    NOT NULL,
             model       TEXT    NOT NULL,
             input       INTEGER NOT NULL,
             cache_write INTEGER NOT NULL,
             cache_read  INTEGER NOT NULL,
             output      INTEGER NOT NULL,
             cost        REAL
         );
         CREATE INDEX IF NOT EXISTS idx_ai_usage_at ON ai_usage (at);",
    )
}

fn insert(db: &Db, at: i64, feature: Feature, t: &Tokens) -> rusqlite::Result<()> {
    db.conn().execute(
        "INSERT INTO ai_usage (at, feature, model, input, cache_write, cache_read, output, cost)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![at, feature.as_str(), t.model, t.input, t.cache_write, t.cache_read, t.output, t.cost()],
    )?;
    Ok(())
}

/// One day's use of one model for one feature.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    /// The day where the user is, as 2026-12-23.
    pub day: String,
    pub feature: String,
    pub model: String,
    pub requests: i64,
    /// All of the prompt, cached or not.
    pub input: i64,
    /// The part of `input` read back from the cache, at a fraction of the price.
    pub cached: i64,
    pub output: i64,
    /// In dollars, leaving out requests with no known price.
    pub cost: f64,
    /// How many requests those were.
    pub unpriced: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub rows: Vec<UsageRow>,
    /// When the first request ever was recorded.
    pub since: Option<i64>,
}

/// The last `days` days, today included, by day, feature and model.
pub fn report(db: &Db, days: i64) -> rusqlite::Result<UsageReport> {
    let mut stmt = db.conn().prepare(
        "SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, feature, model, COUNT(*),
                SUM(input + cache_write + cache_read), SUM(cache_read), SUM(output),
                COALESCE(SUM(cost), 0.0), SUM(cost IS NULL)
         FROM ai_usage
         WHERE date(at / 1000, 'unixepoch', 'localtime') > date('now', 'localtime', ?1)
         GROUP BY day, feature, model
         ORDER BY day, feature, model",
    )?;
    let rows = stmt
        .query_map(params![format!("-{days} days")], |r| {
            Ok(UsageRow {
                day: r.get(0)?,
                feature: r.get(1)?,
                model: r.get(2)?,
                requests: r.get(3)?,
                input: r.get(4)?,
                cached: r.get(5)?,
                output: r.get(6)?,
                cost: r.get(7)?,
                unpriced: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let since = db.conn().query_row("SELECT MIN(at) FROM ai_usage", [], |r| r.get(0))?;
    Ok(UsageReport { rows, since })
}

#[tauri::command]
pub fn ai_usage(state: tauri::State<'_, crate::commands::AppState>, days: i64) -> Result<UsageReport, String> {
    let db = state.db.lock().unwrap();
    report(&db, days.clamp(1, 365)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tokens(model: &str, input: i64, cache_write: i64, cache_read: i64, output: i64) -> Tokens {
        Tokens { model: model.into(), input, cache_write, cache_read, output, declined: false }
    }

    fn close(a: Option<f64>, b: f64) {
        let a = a.expect("a price");
        assert!((a - b).abs() < 1e-9, "{a} is not {b}");
    }

    #[test]
    fn each_kind_of_token_has_its_own_price() {
        close(tokens("claude-haiku-5-5", 10_000, 0, 0, 2_000).cost(), 0.002);
        close(tokens("claude-opus-5-5", 1_000, 2_000, 10_000, 500).cost(), 0.004 + 0.01 + 0.002 + 0.01);
    }

    #[test]
    fn a_long_haiku_prompt_costs_more_and_cached_tokens_count_towards_it() {
        close(tokens("claude-haiku-5-5", 100_000, 0, 0, 0).cost(), 0.01);
        close(tokens("claude-haiku-5-5", 1_000, 0, 100_000, 0).cost(), 0.0005 + 0.005);
    }

    #[test]
    fn every_model_settings_offers_has_a_price() {
        for m in crate::ai::MODELS {
            assert!(price_of(m, 1).is_some(), "{m}");
        }
        assert!(tokens("claude-something-new", 1, 0, 0, 1).cost().is_none());
    }

    #[test]
    fn a_fallback_counts_both_models() {
        let resp = json!({
            "model": "claude-opus-4-8", "stop_reason": "end_turn",
            "usage": { "input_tokens": 10, "output_tokens": 5, "iterations": [
                { "type": "message", "model": "claude-opus-5-5", "input_tokens": 9, "output_tokens": 0 },
                { "type": "fallback_message", "model": "claude-opus-4-8", "input_tokens": 10, "output_tokens": 5 },
            ] },
        });
        let got = attempts(&resp);
        assert_eq!(got.len(), 2);
        close(got[0].cost(), 0.0);
        close(got[1].cost(), 0.000175);
        assert!(attempts(&json!({ "content": [] })).is_empty());
    }

    #[test]
    fn requests_add_up_by_day_feature_and_model() {
        let db = Db::open_in_memory().unwrap();
        ensure_table(&db).unwrap();
        assert!(report(&db, 7).unwrap().since.is_none());
        let now = now_ms();
        let old = now - 40 * 24 * 60 * 60 * 1000;
        let t = tokens("claude-haiku-5-5", 100, 20, 30, 10);
        insert(&db, now, Feature::Chat, &t).unwrap();
        insert(&db, now, Feature::Chat, &t).unwrap();
        insert(&db, now, Feature::Sorting, &tokens("mystery", 1, 0, 0, 1)).unwrap();
        insert(&db, old, Feature::Chat, &t).unwrap();

        let r = report(&db, 30).unwrap();
        assert_eq!(r.since, Some(old));
        assert_eq!(r.rows.len(), 2);
        let chat = &r.rows[0];
        assert_eq!((chat.requests, chat.input, chat.cached, chat.output, chat.unpriced), (2, 300, 60, 20, 0));
        close(Some(chat.cost), 2.0 * t.cost().unwrap());
        assert_eq!((r.rows[1].feature.as_str(), r.rows[1].cost, r.rows[1].unpriced), ("sorting", 0.0, 1));
        assert_eq!(report(&db, 90).unwrap().rows.len(), 3);
    }

    #[test]
    fn a_meter_saves_what_a_response_says() {
        let db = Db::open_in_memory().unwrap();
        ensure_table(&db).unwrap();
        let db = Arc::new(Mutex::new(db));
        Meter::new(db.clone(), Feature::Subjects)
            .record(&json!({ "model": "claude-haiku-5-5", "usage": { "input_tokens": 7, "output_tokens": 3 } }));
        let r = report(&db.lock().unwrap(), 1).unwrap();
        assert_eq!((r.rows[0].feature.as_str(), r.rows[0].input, r.rows[0].output), ("subjects", 7, 3));
    }
}
