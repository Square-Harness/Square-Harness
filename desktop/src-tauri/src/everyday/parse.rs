// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A deliberately small grammar. Nothing is passed through to a shell as syntax.
//! A partial parse never authorizes a prefix.

pub(super) struct Stage {
    pub before: &'static str,
    pub words: Vec<String>,
    pub quiet: bool,
}

fn operator(s: &str) -> Option<&'static str> {
    ["&&", "||", "|", ";", "\n"]
        .into_iter()
        .find(|op| s.starts_with(op))
}

fn boundary(s: &str) -> bool {
    s.is_empty() || s.starts_with([' ', '\t']) || operator(s).is_some()
}

fn pop(s: &mut &str) -> Option<char> {
    let c = s.chars().next()?;
    *s = &s[c.len_utf8()..];
    Some(c)
}

fn word(s: &mut &str, home: bool) -> Option<String> {
    let mut value = String::new();
    let mut quote = None;
    let mut start = true;
    while !s.is_empty() && (quote.is_some() || !boundary(s)) {
        let c = pop(s)?;
        match (quote, c) {
            (Some(q), _) if q == c => quote = None,
            (None, '\'' | '"') => quote = Some(c),
            (Some('\''), _) => value.push(c),
            (_, '\\') => {
                let next = pop(s)?;
                if next == '\n' {
                    return None;
                }
                if quote.is_some() && !matches!(next, '\\' | '$' | '\x60' | '"') {
                    value.push('\\');
                }
                value.push(next);
            }
            (_, '$') | (None, '~') if home && value.is_empty() => {
                if c == '$' {
                    *s = s
                        .strip_prefix("HOME")
                        .or_else(|| s.strip_prefix("{HOME}"))?;
                } else if !start {
                    return None;
                }
                if !s.starts_with('/')
                    && !boundary(s)
                    && !(quote == Some('"') && s.starts_with('"'))
                {
                    return None;
                }
                let base = std::env::var("HOME").ok()?;
                if !std::path::Path::new(&base).is_absolute() {
                    return None;
                }
                value.push_str(&base);
            }
            (_, '$' | '\x60') => return None,
            (Some('"'), _) => value.push(c),
            (None, _) if c.is_alphanumeric() || "_-./:+,=@%!".contains(c) => value.push(c),
            _ => return None,
        }
        start = false;
    }
    (quote.is_none() && !start).then_some(value)
}

pub(super) fn stages(mut s: &str, home: bool) -> Option<Vec<Stage>> {
    let mut result = Vec::new();
    let mut before = ";";
    while !s.is_empty() {
        s = s.trim_start_matches([' ', '\t', '\n']);
        if s.is_empty() {
            break;
        }
        let mut words = Vec::new();
        let mut quiet = false;
        while !s.is_empty() && operator(s).is_none() {
            if quiet {
                return None;
            }
            if let Some(tail) = s.strip_prefix("2>/dev/null").filter(|tail| boundary(tail)) {
                if words.is_empty() {
                    return None;
                }
                quiet = true;
                s = tail;
            } else {
                words.push(word(&mut s, home)?);
            }
            s = s.trim_start_matches([' ', '\t']);
        }
        if words.is_empty() {
            return None;
        }
        result.push(Stage {
            before,
            words,
            quiet,
        });
        if s.is_empty() {
            return Some(result);
        }
        let op = operator(s)?;
        s = &s[op.len()..];
        before = if op == "\n" { ";" } else { op };
    }
    (!result.is_empty() && before == ";").then_some(result)
}
