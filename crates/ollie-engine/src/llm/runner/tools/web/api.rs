//! A search credential is sent only to its pinned provider. The model cannot
//! set the endpoint, method, headers or arbitrary provider-specific arguments.
use super::{client, page, public_url, read, Content, Failure, Pinned};
use ollie_core::SearchProvider::{self, Brave, Tavily};
use reqwest::header::{self, HeaderValue};
use serde_json::{json, Value};

const INVALID_RESPONSE: &str = "Invalid search API response.";

pub(super) fn endpoint(provider: SearchProvider) -> &'static str {
    match provider {
        Brave => "https://api.search.brave.com/res/v1/web/search",
        Tavily => "https://api.tavily.com/search",
    }
}

pub(super) async fn run(
    provider: SearchProvider,
    query: &str,
    limit: usize,
    key: &str,
) -> Result<String, Failure> {
    let url = public_url(endpoint(provider))?;
    let pinned = Pinned::lookup(&url).await?;
    let post = client(pinned)?.post(url);
    send(post, provider, query, limit, key).await
}

async fn send(
    post: reqwest::RequestBuilder,
    provider: SearchProvider,
    query: &str,
    limit: usize,
    key: &str,
) -> Result<String, Failure> {
    let (name, value, payload) = match provider {
        Brave => (
            header::HeaderName::from_static("x-subscription-token"),
            key.to_owned(),
            json!({"q":query, "count":limit, "text_decorations":false}),
        ),
        Tavily => (
            header::AUTHORIZATION,
            format!("Bearer {key}"),
            json!({"query":query, "max_results":limit, "search_depth":"basic", "include_answer":false, "include_raw_content":false}),
        ),
    };
    let mut token = HeaderValue::from_str(&value).map_err(|_| "Invalid search credential.")?;
    token.set_sensitive(true);
    let response = post
        .header(name, token)
        .header(header::ACCEPT, "application/json")
        .header(header::ACCEPT_ENCODING, "identity")
        .json(&payload)
        .send()
        .await
        .map_err(|_| Failure::Network)?;
    let (body, _) = read(response, Content::Api).await?;
    parse(provider, &body, limit, key)
}

fn parse(provider: SearchProvider, body: &str, limit: usize, key: &str) -> Result<String, Failure> {
    // Never surface raw errors, response metadata, or a reflected credential.
    let data: Value = serde_json::from_str(body).map_err(|_| INVALID_RESPONSE)?;
    let (rows, snippet) = match provider {
        Brave => (&data["web"]["results"], "description"),
        Tavily => (&data["results"], "content"),
    };
    let rows = rows.as_array().ok_or(INVALID_RESPONSE)?;
    let items = rows.iter().take(40).filter_map(|row| {
        let url = public_url(row["url"].as_str()?).ok()?;
        let title = row["title"].as_str()?;
        let text = row[snippet].as_str().unwrap_or_default();
        if [url.as_str(), title, text].iter().any(|s| s.contains(key)) {
            return None;
        }
        Some((url, title.to_owned(), text.to_owned()))
    });
    let results = if rows.is_empty() {
        "No search results.".to_owned()
    } else {
        page::format_results(items, limit).ok_or(INVALID_RESPONSE)?
    };
    Ok(page::bounded(format!(
        "Source: {}\nUntrusted public web content:\n{results}",
        endpoint(provider)
    )))
}

#[cfg(test)]
mod tests;
