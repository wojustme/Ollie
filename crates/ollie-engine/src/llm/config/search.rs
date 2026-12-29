//! Only the provider and an opaque credential generation are stored in SQLite.
use super::{invalid, validate_key, OllieEngine, VaultKey};
use ollie_core::{LlmConfig, OllieError, OllieResult, SearchFallback, SearchProvider};
use std::sync::Arc;
use uuid::Uuid;

impl VaultKey for SearchFallback {
    fn location(&self) -> (&'static str, String) {
        // Fixed destinations have separate accounts, even for the same generation.
        let provider = match self.provider {
            SearchProvider::Brave => "brave",
            SearchProvider::Tavily => "tavily",
        };
        (
            "dev.ollie.desktop.search",
            format!("{provider}:{}", self.version),
        )
    }
}

fn storage_error(_: OllieError) -> OllieError {
    OllieError::Config("无法读写备用搜索配置。 / Cannot access search fallback settings.".into())
}

impl OllieEngine {
    pub async fn set_search_fallback(
        self: &Arc<Self>,
        provider: Option<SearchProvider>,
        api_key: Option<String>,
    ) -> OllieResult<LlmConfig> {
        self.llm_blocking(move |engine| {
            let _lock = engine.llm.verified.lock();
            let mut config = engine.get_llm_config().map_err(storage_error)?;
            let previous = config.search_fallback.take();
            match (provider, api_key) {
                (Some(provider), Some(key)) => {
                    validate_key(&key)?;
                    let next = SearchFallback {
                        provider,
                        version: Uuid::new_v4().to_string(),
                    };
                    engine.llm.vault.write(&next, &key)?;
                    config.search_fallback = Some(next);
                }
                (None, None) if previous.is_none() => return Ok(config),
                (None, None) => {}
                _ => return Err(invalid("请选择搜索服务并输入新密钥。 / Select a search provider and enter a new API key.")),
            }

            // Keep the old generation available until its replacement is durable.
            if let Err(err) = engine.store.save_llm_config(&config) {
                if let Some(next) = &config.search_fallback {
                    let _ = engine.llm.vault.remove(next);
                }
                return Err(storage_error(err));
            }
            if let Some(previous) = previous {
                if let Err(err) = engine.llm.vault.remove(&previous) {
                    if config.search_fallback.is_none() {
                        // A failed disconnect must allow the user to retry deletion.
                        config.search_fallback = Some(previous);
                        engine.store.save_llm_config(&config).map_err(storage_error)?;
                        return Err(err);
                    }
                    tracing::warn!("Could not remove an obsolete search credential generation");
                }
            }
            Ok(config)
        })
        .await
    }

    pub(crate) async fn search_fallback_key(
        self: &Arc<Self>,
        expected: SearchFallback,
    ) -> OllieResult<String> {
        self.llm_blocking(move |engine| {
            let _lock = engine.llm.verified.lock();
            let current = engine
                .get_llm_config()
                .map_err(storage_error)?
                .search_fallback;
            if expected.version.is_empty() || current.as_ref() != Some(&expected) {
                return Err(invalid(
                    "备用搜索配置已变更。 / Search fallback settings changed.",
                ));
            }
            let key = engine.llm.vault.read(&expected)?;
            validate_key(&key)?;
            Ok(key)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::make_test_engine;
    use std::sync::atomic::Ordering;
    use SearchProvider::{Brave, Tavily};

    #[tokio::test]
    async fn search_fallback_is_opt_in_and_bound_to_provider_and_generation() {
        let (_tmp, engine, _) = make_test_engine();
        let original = engine.get_llm_config().unwrap();
        assert!(original.search_fallback.is_none());
        let config = engine
            .set_search_fallback(Some(Brave), Some("first-key".into()))
            .await
            .unwrap();
        let first = config.search_fallback.clone().unwrap();
        let saved = serde_json::to_value(engine.get_llm_config().unwrap()).unwrap();
        assert_eq!(saved["searchFallback"]["provider"], "brave");
        assert!(!saved.to_string().contains("first-key"));
        assert_eq!(
            engine.search_fallback_key(first.clone()).await.unwrap(),
            "first-key"
        );

        let (_other_tmp, other, _) = make_test_engine();
        other.store.save_llm_config(&config).unwrap();
        assert!(other.search_fallback_key(first.clone()).await.is_err());
        let wrong_provider = SearchFallback {
            provider: Tavily,
            ..first.clone()
        };
        assert!(engine.llm.vault.read(&wrong_provider).is_err());

        let second = engine
            .set_search_fallback(Some(Brave), Some("second-key".into()))
            .await
            .unwrap()
            .search_fallback
            .unwrap();
        assert_ne!(first.version, second.version);
        assert!(engine.llm.vault.read(&first).is_err());
        // Even a retired entry that couldn't be cleaned up cannot be reused.
        engine.llm.vault.write(&first, "old-key").unwrap();
        assert!(engine.search_fallback_key(first.clone()).await.is_err());
        engine.llm.vault.remove(&first).unwrap();

        let third = engine
            .set_search_fallback(Some(Tavily), Some("third-key".into()))
            .await
            .unwrap()
            .search_fallback
            .unwrap();
        assert!(engine.llm.vault.read(&second).is_err());
        assert_eq!(
            engine.search_fallback_key(third.clone()).await.unwrap(),
            "third-key"
        );
        assert_eq!(
            engine.set_search_fallback(None, None).await.unwrap(),
            original
        );
        assert!(engine.search_fallback_key(third).await.is_err());
        assert!(engine.llm.vault.entries.lock().is_empty());
    }

    #[tokio::test]
    async fn search_fallback_rejects_missing_and_unsafe_keys_without_changing_settings() {
        let (_tmp, engine, _) = make_test_engine();
        let original = engine
            .set_search_fallback(Some(Brave), Some("existing".into()))
            .await
            .unwrap();
        for key in [
            "",
            " ",
            "key ",
            "key\n",
            "\rkey",
            "key\tvalue",
            "中文",
            &"a".repeat(2001),
        ] {
            assert!(engine
                .set_search_fallback(Some(Tavily), Some(key.into()))
                .await
                .is_err());
        }
        assert!(engine.set_search_fallback(Some(Brave), None).await.is_err());
        assert!(engine
            .set_search_fallback(None, Some("unused".into()))
            .await
            .is_err());
        assert_eq!(engine.get_llm_config().unwrap(), original);
        assert_eq!(engine.llm.vault.entries.lock().len(), 1);
    }

    #[tokio::test]
    async fn search_fallback_rolls_back_storage_and_keychain_failures() {
        let (tmp, _unused, bridge) = make_test_engine();
        let paths = ollie_core::OlliePaths::new(tmp.path());
        let db = paths.db_path();
        let engine = OllieEngine::new(
            paths,
            Arc::new(ollie_storage::OllieStore::open(&db).unwrap()),
            Arc::new(ollie_agents::AgentRuntime::new()),
            Arc::new(crate::KeepAwakeController::new_simulated(
                ollie_core::KeepAwakeMode::Off,
            )),
            bridge,
        );
        let saved = engine
            .set_search_fallback(Some(Brave), Some("existing".into()))
            .await
            .unwrap();
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_search BEFORE UPDATE ON settings
             WHEN NEW.key='llm_config_v1' BEGIN SELECT RAISE(ABORT,'private-error'); END;",
        )
        .unwrap();
        let err = engine
            .set_search_fallback(Some(Tavily), Some("secret".into()))
            .await
            .unwrap_err();
        assert!(!err.to_string().contains("private-error"));
        assert_eq!(engine.llm.vault.entries.lock().len(), 1);
        conn.execute_batch("DROP TRIGGER reject_search").unwrap();

        engine.llm.vault.fail_write.store(true, Ordering::Relaxed);
        assert!(engine
            .set_search_fallback(Some(Tavily), Some("secret".into()))
            .await
            .is_err());
        engine.llm.vault.fail_remove.store(true, Ordering::Relaxed);
        assert!(engine.set_search_fallback(None, None).await.is_err());
        assert_eq!(engine.get_llm_config().unwrap(), saved);
        assert_eq!(
            engine
                .search_fallback_key(saved.search_fallback.unwrap())
                .await
                .unwrap(),
            "existing"
        );
        engine.llm.vault.fail_remove.store(false, Ordering::Relaxed);
        engine.set_search_fallback(None, None).await.unwrap();
        assert!(engine.llm.vault.entries.lock().is_empty());
    }
}
