//! Header parsing.
//!
//! Split out from the HTTP client because this is where the fiddly, testable
//! logic lives — address lists and mailing-list identifiers are both easy to
//! get subtly wrong, and getting them wrong means the gatekeeper trusts or
//! gates the wrong person.

use crate::model::Address;

/// Splits an RFC 5322 address list on its top-level commas.
///
/// A naive `split(',')` breaks on the very common
/// `"Smith, John" <john@example.com>` — the display name's comma would produce
/// two fragments, neither parseable, and the user would silently lose a
/// recipient from their sent-mail trust index. So commas inside quotes or
/// angle brackets are not separators.
pub fn split_address_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut in_angles = false;

    for c in raw.chars() {
        match c {
            '"' => {
                in_quotes = !in_quotes;
                current.push(c);
            }
            '<' if !in_quotes => {
                in_angles = true;
                current.push(c);
            }
            '>' if !in_quotes => {
                in_angles = false;
                current.push(c);
            }
            ',' if !in_quotes && !in_angles => {
                if !current.trim().is_empty() {
                    out.push(current.trim().to_string());
                }
                current.clear();
            }
            _ => current.push(c),
        }
    }
    if !current.trim().is_empty() {
        out.push(current.trim().to_string());
    }
    out
}

/// Parses every address in a `To`/`Cc` style header, discarding unparseable
/// fragments rather than failing the whole message.
pub fn parse_address_list(raw: &str) -> Vec<Address> {
    split_address_list(raw)
        .iter()
        .filter_map(|s| Address::parse(s))
        .collect()
}

/// Extracts the mailing-list identity from a `List-Id` header.
///
/// The value is normally `Description <list.example.com>`, but the bare form
/// `<list.example.com>` and an unbracketed value both occur in the wild.
pub fn parse_list_id(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let inner = match (raw.rfind('<'), raw.rfind('>')) {
        (Some(open), Some(close)) if close > open => &raw[open + 1..close],
        _ => raw,
    };
    let inner = inner.trim().to_lowercase();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_plain_list() {
        let parts = split_address_list("a@x.com, b@y.com,c@z.com");
        assert_eq!(parts, vec!["a@x.com", "b@y.com", "c@z.com"]);
    }

    #[test]
    fn a_comma_inside_a_quoted_display_name_is_not_a_separator() {
        let parts = split_address_list("\"Smith, John\" <john@example.com>, jane@example.com");
        assert_eq!(
            parts,
            vec!["\"Smith, John\" <john@example.com>", "jane@example.com"]
        );
    }

    #[test]
    fn handles_angle_brackets_and_extra_whitespace() {
        let parts = split_address_list("  John <john@x.com> ,   Jane <jane@y.com>  ");
        assert_eq!(parts, vec!["John <john@x.com>", "Jane <jane@y.com>"]);
    }

    #[test]
    fn ignores_empty_fragments() {
        assert_eq!(split_address_list("a@x.com,,  ,b@y.com").len(), 2);
        assert!(split_address_list("").is_empty());
        assert!(split_address_list("   ,  ").is_empty());
    }

    #[test]
    fn parses_a_recipient_list_into_addresses() {
        let addrs = parse_address_list("\"Smith, John\" <John@Example.com>, jane@example.com");
        assert_eq!(addrs.len(), 2);
        assert_eq!(addrs[0].email, "john@example.com");
        assert_eq!(addrs[0].display_name.as_deref(), Some("Smith, John"));
        assert_eq!(addrs[1].email, "jane@example.com");
    }

    #[test]
    fn skips_unparseable_fragments_without_losing_the_rest() {
        // `undisclosed-recipients:;` and similar group syntax shows up in real
        // mail; it must not cost us the valid addresses beside it.
        let addrs = parse_address_list("undisclosed-recipients:;, jane@example.com");
        assert_eq!(addrs.len(), 1);
        assert_eq!(addrs[0].email, "jane@example.com");
    }

    #[test]
    fn parses_the_usual_list_id_form() {
        assert_eq!(
            parse_list_id("Rust Users <rust-users.example.com>").as_deref(),
            Some("rust-users.example.com")
        );
    }

    #[test]
    fn parses_a_bare_bracketed_list_id() {
        assert_eq!(
            parse_list_id("<announce.example.org>").as_deref(),
            Some("announce.example.org")
        );
    }

    #[test]
    fn parses_an_unbracketed_list_id() {
        assert_eq!(
            parse_list_id("announce.example.org").as_deref(),
            Some("announce.example.org")
        );
    }

    #[test]
    fn list_ids_are_case_insensitive() {
        assert_eq!(
            parse_list_id("<Announce.Example.ORG>"),
            parse_list_id("<announce.example.org>")
        );
    }

    #[test]
    fn an_empty_list_id_is_none() {
        assert_eq!(parse_list_id("  "), None);
        assert_eq!(parse_list_id("<>"), None);
    }
}
