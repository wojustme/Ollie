//! Pure extraction. Never loads subresources, executes scripts or opens links.
use super::{public_url, Failure, Request, Url, LIMIT, MAX_RESULT, TRUNCATED};
use dom_query::Document;
use std::collections::HashSet;

pub(super) fn extract(request: Request, text: &str, html: bool) -> Result<String, Failure> {
    let mut output = format!("Source: {}\nUntrusted public web content:\n", request.url);
    if html {
        // Bound work before constructing a DOM (including malformed markup).
        if text.bytes().filter(|b| *b == b'<').count() > 16_384 {
            return Err(LIMIT.into());
        }
        let doc = Document::from(text);
        doc.select("script, style, noscript, template, svg, iframe, object, embed, form input, textarea, [hidden], [aria-hidden=true]").remove();
        match request.limit {
            Some(limit) => output.push_str(&results(&doc, &request.url, limit)?),
            None => {
                let title = doc.select_single("title").formatted_text();
                doc.select("nav, footer, aside, form").remove();
                let body = ["main", "[role=main]", "article", "body"]
                    .iter()
                    .map(|sel| doc.select_single(sel).formatted_text())
                    .find(|s| !s.trim().is_empty())
                    .ok_or("Page contains no readable text.")?;
                if !title.trim().is_empty() {
                    output.push_str(title.trim());
                    output.push('\n');
                }
                output.push_str(body.trim());
            }
        }
    } else if text.trim().is_empty() {
        return Err("Page contains no readable text.".into());
    } else {
        output.push_str(text.trim());
    }
    Ok(bounded(output))
}

pub(super) fn bounded(mut output: String) -> String {
    if output.len() > MAX_RESULT {
        output.truncate(output.floor_char_boundary(MAX_RESULT - TRUNCATED.len()));
        output.push_str(TRUNCATED);
    }
    output
}

fn destination(base: &Url, href: &str) -> Option<Url> {
    let link = base.join(href).ok()?;
    // DuckDuckGo HTML wraps some destinations in a tracking redirect. Decode
    // its destination as data only, and filter it like any other candidate URL.
    if matches!(
        link.host_str(),
        Some("duckduckgo.com" | "html.duckduckgo.com" | "www.duckduckgo.com")
    ) {
        if link.path().trim_end_matches('/') != "/l" {
            return None;
        }
        return link
            .query_pairs()
            .find(|(key, _)| key == "uddg")
            .and_then(|(_, url)| public_url(&url).ok());
    }
    public_url(link.as_str()).ok()
}

fn results(doc: &Document, base: &Url, limit: usize) -> Result<String, Failure> {
    // DuckDuckGo can serve a challenge with a successful HTTP status (e.g. 202).
    // Recognize the actual markup, never a status code or words in a snippet.
    if doc
        .select_single(
            "form#challenge-form, .anomaly-modal__title, form[action*='duckduckgo.com/anomaly.js']",
        )
        .exists()
    {
        return Err(Failure::Challenge);
    }
    if doc
        .select_single(".no-results, .result--no-result")
        .exists()
    {
        return Ok("No search results.".into());
    }
    let rows = doc.select(".result");
    let items = rows.iter().take(40).filter_map(|row| {
        if row.is(".result--ad, .result--sponsored") {
            return None;
        }
        let anchor = row.select_single("a.result__a");
        let url = destination(base, &anchor.attr("href")?)?;
        let title = anchor.formatted_text().to_string();
        let snippet = row
            .select_single(".result__snippet")
            .formatted_text()
            .to_string();
        Some((url, title, snippet))
    });
    format_results(items, limit).ok_or(Failure::Unreadable)
}

pub(super) fn format_results(
    items: impl Iterator<Item = (Url, String, String)>,
    limit: usize,
) -> Option<String> {
    let mut seen = HashSet::new();
    let mut list = Vec::new();
    for (url, title, snippet) in items {
        let title: String = title.trim().chars().take(240).collect();
        if title.is_empty() || !seen.insert(url.clone()) {
            continue;
        }
        let snippet: String = snippet.trim().chars().take(700).collect();
        let i = list.len() + 1;
        list.push(format!("[{i}] {title}\n{url}\n{snippet}"));
        if list.len() >= limit {
            break;
        }
    }
    (!list.is_empty()).then(|| list.join("\n\n"))
}
