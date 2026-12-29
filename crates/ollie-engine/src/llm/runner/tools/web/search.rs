//! Search routing is scoped to one message. No global cooldown or shared
//! queries, and no secondary request on a successful (including empty) search.
use super::super::{external::ResultData, CANCELLED};
use super::{api, fetch, parse, Failure, Pinned, TIMEOUT};
use ollie_agents::CancellationToken;
use ollie_core::{SearchFallback, SearchProvider};
use serde_json::Value;
use std::{
    future::Future,
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(Default)]
pub(in crate::llm::runner::tools) struct Web {
    fallback: Option<SearchFallback>,
    challenged: AtomicBool,
}

impl Web {
    pub(in crate::llm::runner::tools) fn new(fallback: Option<SearchFallback>) -> Self {
        Self {
            fallback,
            ..Self::default()
        }
    }

    pub(in crate::llm::runner::tools) fn paused(&self) -> bool {
        self.fallback.is_none() && self.challenged.load(Ordering::Relaxed)
    }

    pub(in crate::llm::runner::tools) fn target(
        &self,
        name: &str,
        args: &Value,
    ) -> Result<String, String> {
        let request = parse(name, args)?;
        if let (Some(_), Some(fallback)) = (request.limit, &self.fallback) {
            let api = api::endpoint(fallback.provider);
            if self.challenged.load(Ordering::Relaxed) {
                return Ok(api.into());
            }
            return Ok(format!(
                "DuckDuckGo · 失败时 / On failure → {api} · {}",
                request.url
            ));
        }
        Ok(request.url.into())
    }

    pub(in crate::llm::runner::tools) async fn run<F>(
        &self,
        name: &str,
        args: &Value,
        cancel: &CancellationToken,
        authorize: impl FnOnce(SearchFallback) -> F,
    ) -> Result<ResultData, String>
    where
        F: Future<Output = Result<String, String>>,
    {
        let request = parse(name, args)?;
        let limit = request.limit;
        let primary = bounded(async {
            let pinned = Pinned::lookup(&request.url).await?;
            fetch(request, pinned).await
        });
        let run = async {
            let Some(limit) = limit else {
                return primary.await.map(result).map_err(|err| err.to_string());
            };
            let query = args["query"].as_str().ok_or(super::INVALID)?;
            self.search(primary, |fallback| async move {
                let provider = fallback.provider;
                let key = authorize(fallback).await?;
                bounded(api::run(provider, query, limit, &key)).await.map_err(|err| {
                    match err {
                        Failure::Http(401 | 403) => "备用搜索鉴权失败，请检查密钥和权限。 / Search API rejected the credential.".into(),
                        Failure::Http(429) => "备用搜索已限流，请稍后重试。 / Search API rate limited.".into(),
                        _ => err.to_string(),
                    }
                })
            }).await
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(CANCELLED.into()),
            outcome = run => outcome,
        }
    }

    pub(super) async fn search<F>(
        &self,
        primary: impl Future<Output = Result<(String, bool), Failure>>,
        backup: impl FnOnce(SearchFallback) -> F,
    ) -> Result<ResultData, String>
    where
        F: Future<Output = Result<String, String>>,
    {
        let reason = if self.challenged.load(Ordering::Relaxed) {
            Failure::Challenge
        } else {
            match primary.await {
                Ok(output) => return Ok(result(output)),
                Err(Failure::Challenge) => {
                    self.challenged.store(true, Ordering::Relaxed);
                    Failure::Challenge
                }
                Err(
                    err @ (Failure::Http(403 | 408 | 429 | 500..=599)
                    | Failure::Network
                    | Failure::Timeout
                    | Failure::Unreadable),
                ) => err,
                // Invalid input, blocked addresses, size limits etc. must not
                // trigger a second disclosure or spend a search credit.
                Err(err) => return Err(err.to_string()),
            }
        };
        let Some(fallback) = self.fallback.clone() else {
            return Err(reason.to_string());
        };
        let provider = match fallback.provider {
            SearchProvider::Brave => "Brave Search",
            SearchProvider::Tavily => "Tavily",
        };
        let text = backup(fallback).await.map_err(|error| {
            if error == super::super::REJECTED || error == CANCELLED {
                return error;
            }
            format!("{reason} {provider} — {error}")
        })?;
        Ok(ResultData {
            text,
            ok: true,
            receipt: Some(format!("已使用备用搜索 / Used fallback · {provider}")),
            image: None,
        })
    }
}

fn result((text, ok): (String, bool)) -> ResultData {
    ResultData {
        text,
        ok,
        receipt: None,
        image: None,
    }
}

async fn bounded<T>(request: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
    tokio::time::timeout(TIMEOUT, request)
        .await
        .map_err(|_| Failure::Timeout)?
}
