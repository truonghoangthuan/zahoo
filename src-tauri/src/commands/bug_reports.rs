use tauri::State;

use crate::commands::{AppError, AppState, BugReportSubmittedDto};
use crate::supabase::SupabaseError;

pub const BUG_REPORT_TITLE_MIN: usize = 3;
pub const BUG_REPORT_TITLE_MAX: usize = 120;
pub const BUG_REPORT_DESC_MIN: usize = 10;
pub const BUG_REPORT_DESC_MAX: usize = 4000;

pub async fn bug_report_submit_core(
    state: &AppState,
    title: String,
    description: String,
) -> Result<BugReportSubmittedDto, AppError> {
    let sess = state.ensure_active_session().await?;

    let trimmed_title = title.trim();
    let title_len = trimmed_title.chars().count();
    if !(BUG_REPORT_TITLE_MIN..=BUG_REPORT_TITLE_MAX).contains(&title_len) {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Title must be between 3 and 120 characters.",
        ));
    }

    let trimmed_desc = description.trim();
    let desc_len = trimmed_desc.chars().count();
    if !(BUG_REPORT_DESC_MIN..=BUG_REPORT_DESC_MAX).contains(&desc_len) {
        return Err(AppError::new(
            "VALIDATION_ERROR",
            "Description must be between 10 and 4000 characters.",
        ));
    }

    let app_version = env!("CARGO_PKG_VERSION");
    let os_info = format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH);

    let submitted_at = state
        .supabase
        .insert_bug_report(
            &sess.supabase_access_token,
            sess.user_id,
            trimmed_title,
            trimmed_desc,
            app_version,
            &os_info,
        )
        .await
        .map_err(|err| match err {
            SupabaseError::Forbidden("BUG_REPORT_RATE_LIMITED") => AppError::new(
                "RATE_LIMITED",
                "You have submitted too many bug reports recently. Please try again later.",
            ),
            other => AppError::from(other),
        })?;

    tracing::info!("bug_report_submitted");
    Ok(BugReportSubmittedDto { submitted_at })
}

#[tauri::command]
pub async fn bug_report_submit(
    state: State<'_, AppState>,
    title: String,
    description: String,
) -> Result<BugReportSubmittedDto, AppError> {
    bug_report_submit_core(&state, title, description).await
}
