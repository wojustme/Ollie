//! Local context never enters generic app settings, FTS or the outbox payload.
use super::*;
use ollie_core::OllieContextItem;

fn invalid(message: &str) -> OllieError {
    OllieError::InvalidInput(message.into())
}

impl OllieStore {
    /// List notes for a scope and the skill catalog. A turn only retrieves
    /// the body of the selected snapshot. The picker only needs metadata.
    pub fn ollie_context_items(
        &self,
        project_id: Option<&str>,
        with_content: bool,
    ) -> OllieResult<Vec<OllieContextItem>> {
        self.load_context(project_id, with_content, false, None)
    }

    pub fn ollie_context_for_turn(
        &self,
        project_id: Option<&str>,
        selected: Option<&str>,
    ) -> OllieResult<Vec<OllieContextItem>> {
        self.load_context(project_id, true, true, selected)
    }

    fn load_context(
        &self,
        project_id: Option<&str>,
        with_content: bool,
        for_turn: bool,
        selected: Option<&str>,
    ) -> OllieResult<Vec<OllieContextItem>> {
        let conn = self.read_conn();
        let mut statement = conn.prepare(
            "SELECT id, project_id, skill_name, CASE WHEN ?2 THEN content ELSE '' END
             FROM ollie_context
             WHERE (project_id IS NULL OR project_id = ?1) AND (?3 = 0 OR skill_name IS NULL OR id = ?4)
             ORDER BY rowid",
        ).map_err(storage_err)?;
        let rows = statement
            .query_map(params![project_id, with_content, for_turn, selected], |r| {
                Ok(OllieContextItem {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    skill_name: r.get(2)?,
                    content: r.get(3)?,
                })
            })
            .map_err(storage_err)?;
        rows.collect::<Result<_, _>>().map_err(storage_err)
    }

    pub fn save_ollie_context_item(
        &self,
        id: Option<&str>,
        project_id: Option<&str>,
        skill_name: Option<&str>,
        content: &str,
    ) -> OllieResult<()> {
        if content.trim().is_empty() || content.contains('\0') {
            return Err(invalid("请填写有效文字。 / Enter non-empty text."));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        if let Some(skill) = skill_name {
            // Never mutate an imported snapshot: pending deliveries bind its ID.
            if id.is_some()
                || project_id.is_some()
                || skill.trim() != skill
                || skill.is_empty()
                || skill.chars().count() > 64
                || skill.chars().any(char::is_control)
                || content.len() > 64 * 1024
            {
                return Err(invalid("技能名称限 64 字，内容限 64 KiB。 / Use a skill name up to 64 characters and at most 64 KiB of text."));
            }
            let (count, exists): (i64, bool) = tx.query_row(
                "SELECT count(*), count(*) FILTER (WHERE skill_name = ?1) FROM ollie_context WHERE skill_name IS NOT NULL",
                [skill], |row| Ok((row.get(0)?,row.get(1)?))
            ).map_err(storage_err)?;
            if exists || count >= 32 {
                return Err(invalid("技能名称已存在或已达到 32 个技能上限。 / Skill name already used or 32-skill limit reached."));
            }
        } else {
            if let Some(pid) = project_id {
                if get_project_tx(&tx, pid)?.ssh.is_some() {
                    return Err(invalid("仅支持本地项目。 / Local projects only."));
                }
            }
            let (count, bytes): (usize, usize) = tx
                .query_row(
                    "SELECT count(*), COALESCE(sum(length(CAST(content AS BLOB))), 0)
                 FROM ollie_context WHERE project_id IS ?1 AND skill_name IS NULL AND id IS NOT ?2",
                    params![project_id, id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(storage_err)?;
            if count >= 16 || bytes.saturating_add(content.len()) > 8192 {
                return Err(invalid(
                    "每个范围最多 16 条记忆，合计 8 KiB。 / Up to 16 notes and 8 KiB per scope.",
                ));
            }
        }
        if let Some(id) = id {
            let changed = tx.execute(
                "UPDATE ollie_context SET content = ?1 WHERE id = ?2 AND project_id IS ?3 AND skill_name IS NULL",
                params![content, id, project_id],
            ).map_err(storage_err)?;
            if changed != 1 {
                return Err(invalid("记忆已变更，请刷新。 / Reload your notes."));
            }
        } else {
            tx.execute(
                "INSERT INTO ollie_context(id,project_id,skill_name,content) VALUES (?1,?2,?3,?4)",
                params![new_id("ctx"), project_id, skill_name, content],
            )
            .map_err(storage_err)?;
        }
        tx.commit().map_err(storage_err)
    }

    pub fn delete_ollie_context_item(&self, id: &str) -> OllieResult<()> {
        self.conn
            .lock()
            .execute("DELETE FROM ollie_context WHERE id=?1", [id])
            .map_err(storage_err)?;
        Ok(())
    }
}
