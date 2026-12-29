//! Temporary SQLite, synthetic documents, loopback model and the test-only vault.
use super::*;
use ollie_core::OllieSkillRef;

#[tokio::test]
async fn project_notes_and_selected_skill_are_scoped_and_do_not_replay() {
    let (tmp, engine, bridge) = make_test_engine();
    let (target, server) = mock(vec![
        response("OK"),
        response("one"),
        response("two"),
        response("three"),
    ])
    .await;
    connect(&engine, target).await;
    let root = tmp.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    let project = engine
        .create_project(CreateProjectInput {
            name: "memory".into(),
            repo_root_path: root.to_string_lossy().into(),
            worktree_policy: Some(WorktreePolicy::SharedInPlace),
            default_agent_id: Some("ollie".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let pid = Some(project.project_id.as_str());
    engine
        .save_ollie_context_item(None, None, None, "global-value")
        .unwrap();
    engine
        .save_ollie_context_item(None, pid, None, "project-value")
        .unwrap();
    engine
        .save_ollie_context_item(None, None, Some("demo"), "selected-value")
        .unwrap();
    engine
        .save_ollie_context_item(None, None, Some("other"), "unselected-value")
        .unwrap();
    let items = engine.list_ollie_context(pid, false).unwrap();
    assert!(items.iter().all(|i| i.content.is_empty()));
    let t = engine
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id.clone()),
            ..Default::default()
        })
        .unwrap();
    let mut input = message(&t, "Summarize");
    input.agent_id = Some("ollie".into());
    input.model_id = Some(t.active_model_id.clone());
    input.execution_mode = Some(t.execution_mode);
    input.ollie_skill = Some(OllieSkillRef {
        id: items[2].id.clone(),
        name: "demo".into(),
    });
    let turn = engine.send_message(input).await.unwrap();
    let done = finish(&bridge, &turn).await;
    assert_eq!(done.status, TurnStatus::Completed);
    assert!(!serde_json::to_string(&done).unwrap().contains("-value"));
    let other = direct(&engine);
    let turn = engine
        .send_message(message(&other, "direct"))
        .await
        .unwrap();
    finish(&bridge, &turn).await;
    engine.delete_ollie_context_item(&items[0].id).unwrap();
    engine.delete_ollie_context_item(&items[1].id).unwrap();
    let turn = engine.send_message(message(&t, "again")).await.unwrap();
    finish(&bridge, &turn).await;
    let requests = server.await.unwrap();
    let user = requests[1]["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(user["role"], "user");
    for value in [
        "global-value",
        "project-value",
        "selected-value",
        "Summarize",
    ] {
        assert!(user["content"].as_str().unwrap().contains(value));
    }
    assert!(!requests[1].to_string().contains("unselected-value"));
    assert!(requests[2].to_string().contains("global-value"));
    assert!(!requests[2].to_string().contains("project-value"));
    assert!(!requests[2].to_string().contains("selected-value"));
    assert!(!requests[3].to_string().contains("-value"));
    assert!(requests[3].to_string().contains("Summarize"));
    engine
        .save_ollie_context_item(None, pid, None, "cleanup")
        .unwrap();
    engine.store.delete_project(&project.project_id).unwrap();
    assert_eq!(engine.list_ollie_context(pid, true).unwrap().len(), 2);
}

#[tokio::test]
async fn deletion_does_not_retarget_queued_skill_to_a_new_file_with_the_same_name() {
    let (_tmp, engine, _) = make_test_engine();
    let (target, server) = mock(vec![response("OK")]).await;
    connect(&engine, target).await;
    server.await.unwrap();
    engine
        .save_ollie_context_item(None, None, Some("demo"), "version 1")
        .unwrap();
    let item = engine
        .list_ollie_context(None, true)
        .unwrap()
        .pop()
        .unwrap();
    let t = direct(&engine);
    let mut change = queued_message(&t);
    let QueueMutation::Add { entry, .. } = &mut change else {
        unreachable!()
    };
    entry.input.ollie_skill = Some(OllieSkillRef {
        id: item.id.clone(),
        name: "demo".into(),
    });
    engine.mutate_message_queue(&t.thread_id, change).unwrap();
    engine.delete_ollie_context_item(&item.id).unwrap();
    engine
        .save_ollie_context_item(None, None, Some("demo"), "version 2")
        .unwrap();
    let err = engine
        .send_queued_message(&t.thread_id, "queued")
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Skill changed"));
    let saved = engine.store.queued_message(&t.thread_id, "queued").unwrap();
    assert_eq!(saved.input.ollie_skill.as_ref().unwrap().id, item.id);
    assert!(!serde_json::to_string(&saved).unwrap().contains("version 1"));
    assert!(engine
        .queue_receipt(&t.thread_id, "queued")
        .unwrap()
        .is_none());
}

#[test]
fn context_limits_and_immutable_skill_snapshots() {
    let (_tmp, engine, _) = make_test_engine();
    let save = |id: Option<&str>, name: Option<&str>, text: &str| {
        engine.save_ollie_context_item(id, None, name, text)
    };
    assert!(save(None, None, " ").is_err());
    assert!(save(None, Some("skill"), &"a".repeat(65_537)).is_err());
    assert!(save(None, None, &"文".repeat(3000)).is_err());
    save(None, None, "first").unwrap();
    save(None, Some("skill"), "source").unwrap();
    let items = engine.list_ollie_context(None, true).unwrap();
    save(Some(&items[0].id), None, "edited").unwrap();
    assert!(save(Some(&items[1].id), None, "replace skill with note").is_err());
    assert!(save(Some(&items[1].id), Some("skill"), "changed").is_err());
    assert!(save(None, Some("SKILL"), "duplicate").is_err());
    assert_eq!(
        engine.list_ollie_context(None, true).unwrap()[0].content,
        "edited"
    );
}
