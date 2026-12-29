use super::*;
use ollie_core::LlmConfig;

fn stored_config(conn: &Connection) -> OllieResult<LlmConfig> {
    let json: Option<String> = conn
        .query_row(
            "SELECT value_json FROM settings WHERE key='llm_config_v1'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(storage_err)?;
    match json {
        Some(json) => Ok(serde_json::from_str(&json)?),
        None => Ok(LlmConfig::default()),
    }
}

impl OllieStore {
    pub fn llm_config(&self) -> OllieResult<LlmConfig> {
        let mut config = stored_config(&self.read_conn())?;
        config.ensure_presets();
        Ok(config)
    }

    pub fn save_llm_config(&self, config: &LlmConfig) -> OllieResult<()> {
        let conn = self.conn.lock();
        // Keep inactive connections and their credential versions for a future
        // release, without exposing them to the picker or the request runner.
        let mut saved = config.clone();
        saved.providers.extend(
            stored_config(&conn)?
                .providers
                .into_iter()
                .filter(|p| !p.is_supported() && !config.providers.iter().any(|q| q.id == p.id)),
        );
        conn.execute(
            "INSERT INTO settings (key, value_json, updated_at) VALUES ('llm_config_v1', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
            params![serde_json::to_string(&saved)?, now_rfc3339()],
        ).map_err(storage_err)?;
        Ok(())
    }
}

#[test]
fn config_survives_upgrades_and_independent_settings_updates() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("ollie.db");
    let mut config = LlmConfig::default();
    {
        let store = OllieStore::open(&path).unwrap();
        store.save_settings(&AppSettings::default()).unwrap();
        assert_eq!(store.llm_config().unwrap(), config);
        let p = &mut config.providers[0];
        p.connected = true;
        p.version = "key-generation".into();
        p.models[0].id = "vendor/model".into();
        config.primary = p.model_key(&p.models[0]);
        config.reasoning_effort = Some("high".into());
        store.save_llm_config(&config).unwrap();
        store.save_settings(&AppSettings::default()).unwrap();
    }
    let loaded = OllieStore::open(&path).unwrap().llm_config().unwrap();
    assert_eq!(loaded, config);
    assert_eq!(
        loaded.resolve(&loaded.primary).unwrap().1.id,
        "vendor/model"
    );
}

#[test]
fn legacy_connections_stay_on_disk_but_cannot_be_selected() {
    let tmp = tempfile::tempdir().unwrap();
    let store = OllieStore::open(&tmp.path().join("legacy.db")).unwrap();
    let primary = r#"["openai","first","legacy"]"#;
    let raw = serde_json::json!({
        "primary": primary,
        "providers": [{
            "id":"openai", "name":"OpenAI","url":ollie_core::OPENAI_BASE_URL,
            "version":"first","connected":true,"models":[{
                "id":"legacy","name":"Custom label","context":8192,"enabled":true,"tools":true
            }]
        }]
    });
    store.conn.lock().execute(
        "INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('llm_config_v1', ?1, ?2)",
        params![raw.to_string(), now_rfc3339()],
    ).unwrap();
    let mut loaded = store.llm_config().unwrap();
    assert_eq!(loaded, LlmConfig::default());
    assert!(loaded.resolve(primary).is_none());
    loaded.providers[0].models[0].name = "My DeepSeek model".into();
    store.save_llm_config(&loaded).unwrap();
    assert_eq!(store.llm_config().unwrap(), loaded);

    let saved = stored_config(&store.read_conn()).unwrap();
    let legacy = saved.providers.iter().find(|p| p.id == "openai").unwrap();
    assert!(legacy.connected);
    assert_eq!(legacy.version, "first");
    assert_eq!(legacy.protocol, ollie_core::LlmProtocol::OpenaiCompletions);
    assert_eq!(legacy.models[0].name, "Custom label");
    assert!(!legacy.models[0].vision && legacy.models[0].efforts.is_empty());
}
