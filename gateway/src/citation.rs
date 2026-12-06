//! Cited answers: every paid answer names the exact text it was read from, and any
//! lines the model quotes are checked against that text.
//!
//! The check is literal. A quote is `found` when its words appear in the document in
//! the same order, ignoring case, spacing and the quote's own punctuation at its ends.
//! A found quote proves the words are in the pool's document, not that the answer
//! reads them correctly.

use serde_json::{Value, json};

use crate::Pool;

/// Appended to the question when a reader asks for quotes with `splitfill.cite: true`.
/// It goes after the document, so the cached prefix is the same with or without it.
pub(crate) const CITE_INSTRUCTION: &str = "\n\nAfter your answer, quote the exact lines \
     of the document that support it, each on its own line starting with \"> \".";

/// Quotes shorter than this are too common to prove anything.
const MIN_QUOTE_CHARS: usize = 12;
const MAX_QUOTE_CHARS: usize = 500;
const MAX_QUOTES: usize = 8;

/// What a reader needs to check an answer: the pool, the epoch, the content hash of
/// the text and where to read that text. A library pool adds its spec and section.
pub(crate) fn citation(pool: &Pool) -> Value {
    let mut cited = json!({
        "pool_id": pool.id,
        "epoch": pool.epoch,
        "content_hash": pool.content_hash,
        "document": format!("/v1/pools/{}/document", pool.id),
    });
    if let Some(source) = &pool.source {
        for (key, value) in source.as_object().into_iter().flatten() {
            cited[key] = value.clone();
        }
    }
    cited
}

/// Add the citation and the quote check to an answer's `splitfill` object.
pub(crate) fn annotate(output: &mut Value, pool: &Pool) {
    output["splitfill"]["citation"] = citation(pool);
    let answer = output["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    let checked = check_quotes(answer, &pool.document);
    if !checked.is_empty() {
        let verified = checked.iter().all(|quote| quote["found"] == true);
        output["splitfill"]["quotes"] = Value::Array(checked);
        output["splitfill"]["quotes_verified"] = json!(verified);
    }
}

/// Every quote in `answer` with whether it appears in `document`.
pub(crate) fn check_quotes(answer: &str, document: &str) -> Vec<Value> {
    let haystack = normalize(document);
    quotes(answer)
        .into_iter()
        .map(|quote| {
            let found = haystack.contains(&normalize(&quote));
            json!({"text": quote, "found": found})
        })
        .collect()
}

/// Spans the model presents as quotes: each `> ` line, and text in straight or curly
/// double quotes. A passage wrapped over several `> ` lines is checked line by line.
fn quotes(answer: &str) -> Vec<String> {
    let mut found: Vec<String> = answer
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix('>'))
        .map(|rest| rest.trim().to_owned())
        .collect();
    let mut open: Option<usize> = None;
    for (index, character) in answer.char_indices() {
        match (character, open) {
            ('"' | '“', None) => open = Some(index + character.len_utf8()),
            ('"' | '”', Some(start)) => {
                found.push(answer[start..index].to_owned());
                open = None;
            }
            _ => {}
        }
    }
    let mut seen = Vec::new();
    for quote in found {
        let quote = trim_marks(&quote);
        let length = quote.chars().count();
        if (MIN_QUOTE_CHARS..=MAX_QUOTE_CHARS).contains(&length) && !seen.contains(&quote) {
            seen.push(quote);
        }
        if seen.len() == MAX_QUOTES {
            break;
        }
    }
    seen
}

fn trim_marks(quote: &str) -> String {
    quote
        .trim()
        .trim_matches(|c: char| {
            matches!(
                c,
                '"' | '“' | '”' | '\'' | '`' | '.' | ',' | ';' | ':' | '…'
            )
        })
        .trim()
        .to_owned()
}

/// Lowercase words separated by single spaces, with Markdown emphasis and code marks
/// removed, so a quote matches whatever the spacing or formatting of the source.
fn normalize(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '*' | '`' | '_'))
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOCUMENT: &str = "## Specification\n\nA new transaction type, `SET_CODE_TX_TYPE`, \
                            is introduced.\nThe authorization list is processed   before \
                            execution.";

    #[test]
    fn quoted_lines_are_checked_against_the_document() {
        let answer = "It adds a type.\n> The authorization list is processed\n> before execution.\n\
                      It also says \"a brand new opcode called SETCODE\" and \"is introduced\" too.";
        let checked = check_quotes(answer, DOCUMENT);
        assert_eq!(
            checked,
            vec![
                json!({"text": "The authorization list is processed", "found": true}),
                json!({"text": "before execution", "found": true}),
                json!({"text": "a brand new opcode called SETCODE", "found": false}),
                json!({"text": "is introduced", "found": true}),
            ]
        );
    }

    #[test]
    fn formatting_and_case_do_not_matter_but_words_do() {
        let checked = check_quotes(
            "“A NEW transaction type, SET_CODE_TX_TYPE, is introduced.”",
            DOCUMENT,
        );
        assert_eq!(checked[0]["found"], true);
        let checked = check_quotes("\"A new transaction kind is introduced\"", DOCUMENT);
        assert_eq!(checked[0]["found"], false);
    }

    #[test]
    fn short_repeated_or_too_many_quotes_are_skipped() {
        assert!(check_quotes("He said \"yes\" and \"no\".", DOCUMENT).is_empty());
        let many: String = (0..20)
            .map(|i| format!("\"quote number {i:02} here\" "))
            .collect();
        assert_eq!(check_quotes(&many, DOCUMENT).len(), MAX_QUOTES);
        let twice = "\"is processed before execution\" and \"is processed before execution\"";
        assert_eq!(check_quotes(twice, DOCUMENT).len(), 1);
        assert!(check_quotes("No quotes at all.", DOCUMENT).is_empty());
    }
}
