use super::*;
use crate::{llm::runner::tests::KEY, tests::make_test_engine};
use ollie_core::{LlmConfig, LlmProtocol::*};
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

fn page(value: Value) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{value}")
}

async fn server(
    protocol: LlmProtocol,
    pages: Vec<String>,
) -> (LlmProvider, JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let mut paths = vec![];
        for page in pages {
            let (socket, _) = timeout(Duration::from_secs(4), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut reader = BufReader::new(socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).await.unwrap() > 0);
            }
            let path = headers
                .lines()
                .next()
                .unwrap()
                .strip_prefix("GET ")
                .unwrap()
                .strip_suffix(" HTTP/1.1")
                .unwrap();
            assert!(!path.contains(KEY));
            paths.push(path.to_owned());
            let headers = headers.to_ascii_lowercase();
            let expected = match protocol {
                OpenaiCompletions | OpenaiResponses => "authorization: bearer ",
                AnthropicMessages => {
                    assert!(headers.contains("anthropic-version: 2023-06-01"));
                    "x-api-key: "
                }
                GoogleGenerativeAi => "x-goog-api-key: ",
            };
            assert!(headers.contains(&format!("{expected}{KEY}\r\n")));
            assert_eq!(headers.matches(KEY).count(), 1);
            // The client may stop reading on a redirect or a size limit.
            let _ = reader.into_inner().write_all(page.as_bytes()).await;
        }
        paths
    });
    let provider = LlmProvider {
        id: Uuid::new_v4().to_string(),
        name: "Candidate gateway".into(),
        url: format!("http://{address}/v1/"),
        protocol,
        models: vec![],
        version: String::new(),
        connected: false,
    };
    (provider, task)
}

#[tokio::test]
async fn openai_catalogue_paginates_and_deduplicates_model_ids() {
    for protocol in [OpenaiCompletions, OpenaiResponses] {
        let (draft, task) = server(protocol, vec![
            page(json!({"data":[{"id":"org/a"},{"id":"invalid id"}],"has_more":true,"last_id":"org/a"})),
            page(json!({"data":[{"id":"org/a"},{"id":"b","context_length":32768,"name":"Beta"}]})),
        ]).await;
        let models = list(&draft, KEY).await.unwrap();
        assert_eq!(
            task.await.unwrap(),
            ["/v1/models", "/v1/models?after=org%2Fa"]
        );
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "org/a");
        assert_eq!(models[0].context, 8192);
        assert_eq!(models[1].name, "Beta");
        assert_eq!(models[1].context, 32768);
        assert!(models
            .iter()
            .all(|m| m.enabled && !m.vision && !m.tools && m.efforts.is_empty()));
    }
}

#[tokio::test]
async fn openrouter_catalogue_imports_only_advertised_inputs_and_tools() {
    let (draft, task) = server(
        OpenaiCompletions,
        vec![page(json!({"data":[
            {"id":"org/multimodal","architecture":{"input_modalities":["text","image"]},
             "supported_parameters":["tools","reasoning","reasoning_effort"]},
            {"id":"org/other","architecture":{"output_modalities":["image"]},
             "supported_parameters":["tool_choice"]}
        ]}))],
    )
    .await;
    let models = list(&draft, KEY).await.unwrap();
    assert_eq!(task.await.unwrap(), ["/v1/models"]);
    assert!(models[0].vision && models[0].tools && models[0].efforts.is_empty());
    assert!(!models[1].vision && !models[1].tools);
}

#[tokio::test]
async fn deepseek_catalogue_uses_the_official_route_and_optional_capability_fields() {
    let (mut provider, task) = server(
        OpenaiCompletions,
        vec![page(json!({
            "object":"list","data":[
                {"id":"deepseek-flash","name":"DeepSeek-V4.1-Flash","context_window":1048576,
                 "input_modalities":["text","image"],"output_modalities":["text"],
                 "effort":{"supported_levels":["low","high","max"],"default_level":"high"}},
                {"id":"deepseek-v4-pro","context_window":131072,"input_modalities":["text"],
                 "effort":{"supported_levels":["high","high","medium"]}},
                {"id":"upcoming","context_window":64000,"input_modalities":["text","image"],
                 "effort":{"supported_levels":["max"]}},
                {"id":"no-metadata"},
                {"id":"audio","output_modalities":["audio"]},
                {"id":"not-chat","input_modalities":["image"]}
            ]
        }))],
    )
    .await;
    provider.id = DEEPSEEK_PROVIDER_ID.into();
    provider.url = provider.url.trim_end_matches("/v1/").into();
    provider.name = "DeepSeek".into();
    let (_tmp, engine, _) = make_test_engine();
    assert!(engine
        .list_llm_models(provider.clone(), None)
        .await
        .is_err());
    let models = engine
        .list_llm_models(provider, Some(KEY.into()))
        .await
        .unwrap();
    assert_eq!(engine.get_llm_config().unwrap(), LlmConfig::default());
    assert!(engine.llm.vault.entries.lock().is_empty());
    assert!(engine.llm.verified.lock().is_none());
    assert_eq!(task.await.unwrap(), ["/models"]);
    assert_eq!(models.len(), 4);
    assert_eq!(models[0].name, "DeepSeek-V4.1-Flash");
    assert_eq!(models[0].context, 1_048_576);
    assert!(models[0].tools && models[0].vision);
    assert_eq!(models[0].efforts, ["none", "low", "high", "max"]);
    assert_eq!(models[1].context, 131072);
    assert!(models[1].tools && !models[1].vision);
    assert_eq!(models[1].efforts, ["none", "high"]);
    assert_eq!(models[2].context, 64000);
    assert!(!models[2].tools && models[2].vision);
    assert_eq!(models[2].efforts, ["none", "max"]);
    assert_eq!(models[3].context, 8192);
    assert!(!models[3].tools && !models[3].vision && models[3].efforts.is_empty());

    // Imported candidates must be saveable under the same preset constraints.
    let mut official = LlmConfig::default()
        .providers
        .into_iter()
        .find(|p| p.id == DEEPSEEK_PROVIDER_ID)
        .unwrap();
    official.models = models;
    super::super::validate(&official).unwrap();
}

#[tokio::test]
async fn deepseek_can_list_with_a_saved_key_without_changing_the_connection() {
    let (_tmp, engine, _) = make_test_engine();
    let (draft, task) = server(
        OpenaiCompletions,
        vec![page(json!({"data":[{"id":"deepseek-flash"}]}))],
    )
    .await;
    let mut config = LlmConfig::default();
    let saved = &mut config.providers[0];
    saved.url = draft.url.trim_end_matches("/v1/").into();
    saved.connected = true;
    saved.version = Uuid::new_v4().to_string();
    engine.llm.vault.write(saved, KEY).unwrap();
    let provider = saved.clone();
    engine.store.save_llm_config(&config).unwrap();
    let models = engine.list_llm_models(provider, None).await.unwrap();
    assert_eq!(models, [deepseek_model("deepseek-flash").unwrap()]);
    assert_eq!(task.await.unwrap(), ["/models"]);
    assert_eq!(engine.get_llm_config().unwrap(), config);
}

#[tokio::test]
async fn deepseek_anthropic_uses_the_shared_catalogue_but_preserves_the_inference_route() {
    // The model directory has its own path and uses bearer authentication
    // for both formats. The fixture checks that only one credential is sent.
    let (mut provider, task) = server(
        OpenaiCompletions,
        vec![page(json!({
            "data": [
                {"id":"deepseek-flash","name":"Flash","context_window":65536,
                 "input_modalities":["text","image"],"effort":{"supported_levels":["low","max"]}},
                {"id":"deepseek-v4-pro"}
            ]
        }))],
    )
    .await;
    provider.id = DEEPSEEK_PROVIDER_ID.into();
    provider.protocol = AnthropicMessages;
    provider.url = format!("{}/anthropic/v1", provider.url.trim_end_matches("/v1/"));
    let models = list(&provider, KEY).await.unwrap();
    assert_eq!(task.await.unwrap(), ["/models"]);
    assert_eq!(models[0].name, "Flash");
    assert_eq!(models[0].context, 65536);
    assert_eq!(models[0].efforts, ["none", "low", "max"]);
    assert!(models[0].vision && models[0].tools);
    assert_eq!(models[1], deepseek_model("deepseek-v4-pro").unwrap());
    assert_eq!(provider.protocol, AnthropicMessages);
    assert!(provider.url.ends_with("/anthropic/v1"));
}

#[tokio::test]
async fn deepseek_presets_fill_missing_data_only_for_the_official_provider() {
    let body = page(json!({"data":[{"id":"deepseek-flash"},{"id":"deepseek-v4-pro"}]}));
    let (mut provider, task) = server(OpenaiCompletions, vec![body.clone(), body]).await;
    provider.name = "DeepSeek".into();
    let custom = list(&provider, KEY).await.unwrap();
    assert!(custom
        .iter()
        .all(|m| m.context == 8192 && !m.tools && !m.vision && m.efforts.is_empty()));
    provider.id = DEEPSEEK_PROVIDER_ID.into();
    let models = list(&provider, KEY).await.unwrap();
    assert_eq!(
        models,
        [
            deepseek_model("deepseek-flash").unwrap(),
            deepseek_model("deepseek-v4-pro").unwrap()
        ]
    );
    task.await.unwrap();
    let restricted = parse_model(
        &provider,
        &json!({
            "id":"deepseek-flash", "input_modalities":["text"],"effort":{"supported_levels":[]}
        }),
    )
    .unwrap();
    assert!(!restricted.vision);
    assert_eq!(restricted.efforts, ["none"]);
    let pro = parse_model(
        &provider,
        &json!({
            "id":"deepseek-v4-pro","context_window":2000000,"input_modalities":["text","image"]
        }),
    )
    .unwrap();
    assert!(!pro.vision);
    assert_eq!(pro.context, 1_048_576);
}

#[tokio::test]
async fn anthropic_catalogue_uses_only_explicit_capabilities() {
    let (draft, task) = server(
        AnthropicMessages,
        vec![
            page(
                json!({"data":[{"id":"a","display_name":"Alpha","max_input_tokens":200000,
            "capabilities":{"image_input":{"supported":true},"effort":{"supported":true,
                "low":{"supported":false},"high":{"supported":true},"max":{"supported":true}}}
        }],"has_more":true,"last_id":"a"}),
            ),
            page(json!({"data":[{"id":"b"}],"has_more":false})),
        ],
    )
    .await;
    let models = list(&draft, KEY).await.unwrap();
    assert_eq!(task.await.unwrap(), ["/v1/models", "/v1/models?after_id=a"]);
    assert_eq!(models[0].name, "Alpha");
    assert_eq!(models[0].context, 200000);
    assert!(models[0].vision && !models[0].tools);
    assert_eq!(models[0].efforts, ["high"]);
    assert!(models[1].efforts.is_empty() && !models[1].vision);
}

#[tokio::test]
async fn google_filters_non_generators_and_escapes_page_tokens_in_place() {
    let (draft, task) = server(GoogleGenerativeAi, vec![
        page(json!({"models":[
            {"name":"models/a","displayName":"Alpha","inputTokenLimit":65536,"supportedGenerationMethods":["generateContent"]},
            {"name":"models/embed","supportedGenerationMethods":["embedContent"]},
            {"name":"models/../invalid"}
        ],"nextPageToken":"x&to=other"})),
        page(json!({"models":[{"name":"models/b"}]})),
    ]).await;
    let models = list(&draft, KEY).await.unwrap();
    assert_eq!(
        task.await.unwrap(),
        ["/v1/models", "/v1/models?pageToken=x%26to%3Dother"]
    );
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].name, "Alpha");
    assert_eq!(models[0].context, 65536);
    assert_eq!(models[0].id, "a");
    assert_eq!(models[1].id, "b");
}

#[tokio::test]
async fn rejects_redirects_secret_echoes_bad_pages_and_oversized_lists() {
    let repeating = page(json!({"data":[],"has_more":true,"last_id":"same"}));
    let too_many: Vec<_> = (0..=MAX_MODELS)
        .map(|i| json!({"id":format!("m{i}")}))
        .collect();
    let endless = (0..MAX_PAGES)
        .map(|i| page(json!({"data":[],"has_more":true,"last_id":i.to_string()})))
        .collect();
    for (pages, reason) in [
        (
            vec![format!(
                "HTTP/1.1 307 Redirect\r\nLocation: http://127.0.0.1:1/{KEY}\r\n\r\n"
            )],
            wire::http_error(307),
        ),
        (
            vec![format!("HTTP/1.1 401 Unauthorized\r\n\r\n{KEY}")],
            wire::http_error(401),
        ),
        (
            vec![page(
                json!({"data":[{"id":"a","name":format!("Bearer {KEY}")}]}),
            )],
            INVALID,
        ),
        (vec![page(json!({"error":{"message":KEY}}))], INVALID),
        (vec![repeating.clone(), repeating], INVALID),
        (endless, LIMIT),
        (vec![page(json!({"data":too_many}))], LIMIT),
        (
            vec![page(json!({"data":[],"padding":".".repeat(MAX_BYTES)}))],
            LIMIT,
        ),
    ] {
        let (provider, task) = server(OpenaiResponses, pages).await;
        let error = list(&provider, KEY).await.unwrap_err().to_string();
        assert!(error.contains(reason), "{error}");
        assert!(!error.contains(KEY));
        task.await.unwrap();
    }
}
#[tokio::test]
async fn chatgpt_catalogue_uses_only_the_current_accounts_listed_models_in_server_order() {
    let (mut provider, task) = server(
        OpenaiResponses,
        vec![page(json!({
            "data":[{"id":"not-api-keys"}],
            "models":[
                {"slug":"z","display_name":"First","visibility":"list","context_window":190000,
                    "supported_reasoning_levels":[{"effort":"low"},{"effort":"xhigh"},"medium"],
                    "input_modalities":["text","image"]},
                {"slug":"restricted","display_name":"Hidden","visibility":"hide"},
                {"slug":"unspecified","display_name":"No visibility"},
                {"slug":"a","display_name":"Second","visibility":"list","supports_tools":false}
            ]
        }))],
    )
    .await;
    provider.id = CHATGPT_PROVIDER_ID.into();
    provider.url.pop();
    let models = list(&provider, KEY).await.unwrap();
    assert_eq!(task.await.unwrap(), ["/v1/models"]);
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "z");
    assert_eq!(models[0].name, "First");
    assert_eq!(models[0].context, 190000);
    assert!(models[0].tools && models[0].vision);
    assert_eq!(models[0].efforts, ["low", "medium"]);
    assert_eq!(models[1].id, "a");
    assert!(models[1].efforts.is_empty() && !models[1].tools && !models[1].vision);
}

#[tokio::test]
async fn chatgpt_catalogue_rejects_unavailable_or_bad_metadata_and_foreign_urls() {
    for page in [
        json!({"models":[]}),
        json!({"models":[{"visibility":"hide","slug":"x","display_name":"Hidden"}]}),
    ] {
        assert!(plan_models(&page, KEY).unwrap().is_empty());
    }
    for json in [
        json!({"data":[{"id":"api-only"}]}),
        json!({"models":[{"visibility":"list","slug":"bad id","display_name":"Bad"}]}),
        json!({"models":[{"visibility":"list","slug":"x"}]}),
        json!({"models":[{"visibility":"list","slug":"x","display_name":format!("Bearer {KEY}")}]}),
        json!({"models":[{"visibility":"list","slug":KEY,"display_name":"Echo"}]}),
    ] {
        let error = plan_models(&json, KEY).unwrap_err();
        assert!(!error.contains(KEY));
    }
    let (mut provider,task)=server(OpenaiResponses,vec![format!("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nx-request-id: req_abc123\r\n\r\n{{\"detail\":\"{KEY}\"}}")]).await;
    provider.id = CHATGPT_PROVIDER_ID.into();
    provider.url.pop();
    for (protocol, url) in [
        (OpenaiCompletions, ollie_core::OPENAI_BASE_URL),
        (OpenaiResponses, "https://api.openai.com.example.org/v1"),
    ] {
        let mut bad = provider.clone();
        bad.protocol = protocol;
        bad.url = url.into();
        assert!(list(&bad, KEY)
            .await
            .unwrap_err()
            .to_string()
            .contains("Invalid ChatGPT"));
    }
    let error = list(&provider, KEY).await.unwrap_err().to_string();
    assert!(error.contains("401") && error.contains("req_abc123") && error.contains("detail"));
    assert!(!error.contains(KEY));
    assert_eq!(task.await.unwrap(), ["/v1/models"]);
}
