// Tests go through the real staging receipts, queue and send path with a local HTTP server.
use super::*;

fn image(engine: &OllieEngine) -> ollie_core::AttachmentRef {
    engine
        .store
        .stage_attachment_bytes(
            &engine.paths.blobs_dir(),
            "private-photo.png",
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
        )
        .unwrap()
}

#[tokio::test]
async fn image_only_message_sends_verified_bytes_once_and_effort_stays_pinned() {
    let (_tmp, engine, bridge) = make_test_engine();
    let (mut target, server) =
        mock(vec![response("OK"), response("Seen."), response("After.")]).await;
    target.model.vision = true;
    target.model.efforts = vec!["low".into(), "high".into()];
    let config = connect(&engine, target).await;
    engine
        .set_llm_defaults(config.primary.clone(), Some("high".into()))
        .await
        .unwrap();
    let thread = direct(&engine);
    assert_eq!(thread.reasoning_effort.as_deref(), Some("high"));
    engine
        .set_llm_defaults(config.primary.clone(), Some("low".into()))
        .await
        .unwrap();
    let file = image(&engine);
    let mut input = message(&thread, "");
    input.attachments = vec![file.clone()];
    let turn = engine.send_message(input).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert_eq!(done.attachments.len(), 1);
    assert_eq!(done.attachments[0].attachment_id, file.attachment_id);
    assert_eq!(done.reasoning_effort.as_deref(), Some("high"));
    assert!(!serde_json::to_string(&done).unwrap().contains("base64"));
    let mut next = message(&thread, "What was the last reply?");
    next.reasoning_effort = Some(None);
    let after = engine.send_message(next).await.unwrap();
    assert!(finish(&bridge, &after).await.reasoning_effort.is_none());
    let bodies = server.await.unwrap();
    assert!(bodies[0].get("reasoning_effort").is_none());
    assert_eq!(bodies[1]["reasoning_effort"], "high");
    assert!(bodies[1]
        .to_string()
        .contains("data:image/png;base64,iVBORw0KGgo"));
    assert!(bodies[2].get("reasoning_effort").is_none());
    assert!(bodies[2].to_string().contains("Seen."));
    assert!(!bodies[2].to_string().contains("base64"));
    for body in bodies {
        let body = body.to_string();
        assert!(!body.contains(&file.name) && !body.contains(&file.path));
    }
}

#[tokio::test]
async fn capability_changes_or_invalid_images_cannot_consume_a_pending_turn() {
    let (_tmp, engine, _bridge) = make_test_engine();
    let (mut target, server) = mock(vec![response("OK")]).await;
    target.model.vision = true;
    target.model.efforts = vec!["high".into()];
    let config = connect(&engine, target).await;
    let thread = direct(&engine);
    let mut bad = message(&thread, "unsupported");
    bad.reasoning_effort = Some(Some("low".into()));
    assert!(engine.send_message(bad).await.is_err());
    let mut bad = message(&thread, "not an image");
    bad.attachments.push(
        engine
            .store
            .stage_attachment_bytes(&engine.paths.blobs_dir(), "text.txt", b"hello")
            .unwrap(),
    );
    assert!(engine.send_message(bad).await.is_err());
    let file = image(&engine);
    let mut forged = file.clone();
    forged.attachment_id.push('X');
    let mut bad = message(&thread, "invalid receipt");
    bad.attachments.push(forged);
    assert!(engine.send_message(bad).await.is_err());
    enqueue(&engine, &thread);
    let mut entry = engine
        .store
        .queued_message(&thread.thread_id, "queued")
        .unwrap();
    entry.input.reasoning_effort = Some(Some("high".into()));
    entry.input.attachments.push(file.clone());
    engine
        .mutate_message_queue(&thread.thread_id, QueueMutation::Replace { entry })
        .unwrap();
    let mut provider = config.resolve(&config.primary).unwrap().0.clone();
    provider.models[0].vision = false;
    engine
        .save_llm_provider(provider.clone(), None, None)
        .await
        .unwrap();
    assert!(engine
        .send_queued_message(&thread.thread_id, "queued")
        .await
        .is_err());
    provider.models[0].vision = true;
    provider.models[0].efforts.clear();
    engine
        .save_llm_provider(provider.clone(), None, None)
        .await
        .unwrap();
    assert!(engine
        .send_queued_message(&thread.thread_id, "queued")
        .await
        .is_err());
    provider.models[0].efforts.push("high".into());
    engine
        .save_llm_provider(provider, None, None)
        .await
        .unwrap();
    std::fs::write(&file.path, b"changed").unwrap();
    assert!(engine
        .send_queued_message(&thread.thread_id, "queued")
        .await
        .is_err());
    assert!(engine
        .store
        .queued_message(&thread.thread_id, "queued")
        .is_ok());
    assert_eq!(engine.store.next_turn_seq(&thread.thread_id).unwrap(), 1);
    assert_eq!(server.await.unwrap().len(), 1);
}
