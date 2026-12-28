use super::*;
use ollie_core::LlmConfig;

impl OllieStore {
    pub fn llm_config(&self) -> OllieResult<LlmConfig> {
        let json: Option<String> = self
            .read_conn()
            .query_row(
                "SELECT value_json FROM settings WHERE key='llm_config_v1'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        let mut config = match json {
            Some(json) => serde_json::from_str(&json)?,
            None => LlmConfig::default(),
        };
        config.ensure_presets();
        Ok(config)
    }

    pub fn save_llm_config(&self, config: &LlmConfig) -> OllieResult<()> {
        self.conn.lock().execute(
            "INSERT INTO settings (key, value_json, updated_at) VALUES ('llm_config_v1', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
            params![serde_json::to_string(config)?, now_rfc3339()],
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
fn reading_a_legacy_connection_appends_missing_presets_without_replacing_it() {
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
    let loaded = store.llm_config().unwrap();
    assert_eq!(loaded.primary, primary);
    let (provider, model) = loaded.resolve(primary).unwrap();
    assert_eq!(
        provider.protocol,
        ollie_core::LlmProtocol::OpenaiCompletions
    );
    assert_eq!(model.name, "Custom label");
    assert_eq!(loaded.providers[1..], LlmConfig::default().providers[1..]);
    store.save_llm_config(&loaded).unwrap();
    assert_eq!(store.llm_config().unwrap(), loaded);
}
