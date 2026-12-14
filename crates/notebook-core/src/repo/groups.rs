use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::error::{CoreError, CoreResult};
use crate::id::{new_group_id, now_ms};
use crate::models::{CreateGroupInput, Group, UpdateGroupInput};

pub(crate) fn row_to_group(row: &rusqlite::Row<'_>) -> rusqlite::Result<Group> {
    Ok(Group {
        id: row.get("id")?,
        name: row.get("name")?,
        sort_order: row.get("sort_order")?,
        collapsed: row.get::<_, i64>("collapsed")? != 0,
        deleted_at: row.get("deleted_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub fn list_groups(conn: &Connection, include_deleted: bool) -> CoreResult<Vec<Group>> {
    let sql = if include_deleted {
        "SELECT id, name, sort_order, collapsed, deleted_at, created_at, updated_at
         FROM groups ORDER BY sort_order ASC, created_at ASC"
    } else {
        "SELECT id, name, sort_order, collapsed, deleted_at, created_at, updated_at
         FROM groups WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let groups = stmt
        .query_map([], row_to_group)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(groups)
}

pub fn get_group(conn: &Connection, id: &str) -> CoreResult<Group> {
    conn.query_row(
        "SELECT id, name, sort_order, collapsed, deleted_at, created_at, updated_at
         FROM groups WHERE id = ?1",
        [id],
        row_to_group,
    )
    .optional()?
    .ok_or_else(|| CoreError::GroupNotFound { id: id.to_string() })
}

pub fn create_group(conn: &mut Connection, input: CreateGroupInput) -> CoreResult<Group> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(CoreError::Validation("Group name cannot be empty".into()));
    }
    if let Some(v) = input.sort_order {
        if !v.is_finite() {
            return Err(CoreError::Validation("Group sort_order must be finite".into()));
        }
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let sort_order = match input.sort_order {
        Some(v) => v,
        None => {
            let max_order: Option<f64> = tx.query_row(
                "SELECT MAX(sort_order) FROM groups WHERE deleted_at IS NULL",
                [],
                |row| row.get(0),
            )?;
            max_order.map(|m| m + 1000.0).unwrap_or(1000.0)
        }
    };

    let now = now_ms();
    let id = new_group_id();
    tx.execute(
        "INSERT INTO groups (id, name, sort_order, collapsed, deleted_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, NULL, ?4, ?4)",
        params![id, name, sort_order, now],
    )?;

    let created = get_group(&tx, &id)?;
    tx.commit()?;
    Ok(created)
}

pub fn update_group(conn: &mut Connection, id: &str, input: UpdateGroupInput) -> CoreResult<Group> {
    if let Some(v) = input.sort_order {
        if !v.is_finite() {
            return Err(CoreError::Validation("Group sort_order must be finite".into()));
        }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = get_group(&tx, id)?;
    if existing.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot update a group in trash; restore it first".into(),
        ));
    }

    let next_name = match input.name {
        Some(ref n) => {
            let trimmed = n.trim();
            if trimmed.is_empty() {
                return Err(CoreError::Validation("Group name cannot be empty".into()));
            }
            trimmed.to_string()
        }
        None => existing.name,
    };
    let next_sort = input.sort_order.unwrap_or(existing.sort_order);
    let next_collapsed = input.collapsed.unwrap_or(existing.collapsed);
    let now = now_ms();

    tx.execute(
        "UPDATE groups SET name = ?1, sort_order = ?2, collapsed = ?3, updated_at = ?4 WHERE id = ?5",
        params![
            next_name,
            next_sort,
            if next_collapsed { 1_i64 } else { 0_i64 },
            now,
            id
        ],
    )?;

    let updated = get_group(&tx, id)?;
    tx.commit()?;
    Ok(updated)
}
