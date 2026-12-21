use chrono::{DateTime, Duration, Utc};
use serde_json::json;
use uuid::Uuid;

use super::is_auth_error;
use crate::supabase::{BugReportRow, SupabaseClient, SupabaseError};

pub const BUG_REPORT_MAX_PER_HOUR: usize = 10;

pub fn classify_bug_report_response(
    status: reqwest::StatusCode,
    text: &str,
) -> Result<(), SupabaseError> {
    if is_auth_error(status.as_u16(), text) {
        return Err(SupabaseError::AuthRejected("JWT expired or unauthorized"));
    }
    if text.contains("BUG_REPORT_RATE_LIMITED") {
        return Err(SupabaseError::Forbidden("BUG_REPORT_RATE_LIMITED"));
    }
    if status == reqwest::StatusCode::FORBIDDEN || text.contains("42501") {
        return Err(SupabaseError::Forbidden("permission denied"));
    }
    if !status.is_success() {
        return Err(SupabaseError::InvalidResponse);
    }
    Ok(())
}

impl SupabaseClient {
    pub async fn insert_bug_report(
        &self,
        access_token: &str,
        reporter_id: Uuid,
        title: &str,
        description: &str,
        app_version: &str,
        os_info: &str,
    ) -> Result<DateTime<Utc>, SupabaseError> {
        let now = Utc::now();
        if self.config.is_none() {
            let mut store = self.local_store.lock().expect("local store");
            let cutoff = now - Duration::hours(1);
            let recent = store
                .bug_reports
                .iter()
                .filter(|r| r.reporter_id == reporter_id && r.created_at >= cutoff)
                .count();
            if recent >= BUG_REPORT_MAX_PER_HOUR {
                return Err(SupabaseError::Forbidden("BUG_REPORT_RATE_LIMITED"));
            }
            store.bug_reports.push(BugReportRow {
                id: Uuid::new_v4(),
                reporter_id,
                title: title.to_string(),
                description: description.to_string(),
                app_version: app_version.to_string(),
                os_info: os_info.to_string(),
                created_at: now,
            });
            return Ok(now);
        }

        let payload = json!({
            "reporter_id": reporter_id,
            "title": title,
            "description": description,
            "app_version": app_version,
            "os_info": os_info,
        });
        let (status, text) = self
            .postgrest_request(
                reqwest::Method::POST,
                "bug_reports",
                access_token,
                Some(&payload),
                &[("Prefer", "return=minimal")],
            )
            .await?;
        classify_bug_report_response(status, &text)?;
        Ok(now)
    }
}
