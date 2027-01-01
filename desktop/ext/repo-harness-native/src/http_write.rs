use crate::async_bridge::run_blocking;
use crate::state::runtime;
use nsh_core::prelude::*;
use serde_json::json;
use std::time::Duration;

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct WriteHttpReply {
    pub status: u32,
    pub body: String,
}

fn error_reply(status: u32, code: &str, message: &str, next_action: &str) -> WriteHttpReply {
    WriteHttpReply {
        status,
        body: json!({
            "error": {
                "code": code,
                "message": message,
                "next_action": next_action,
            }
        })
        .to_string(),
    }
}

fn is_valid_api_path(path: &str) -> bool {
    path.starts_with("/api/v1/")
        && !path.contains("..")
        && !path.contains('\r')
        && !path.contains('\n')
        && !path.chars().any(|c| c.is_control())
}

const OBSERVE: &str = "/api/v1/conversation/observe";

pub async fn post_write(path: String, body_json: String) -> WriteHttpReply {
    if !is_valid_api_path(&path) || path.starts_with(OBSERVE) {
        return error_reply(
            400,
            "invalid_request",
            "Write requests must target /api/v1/.",
            "Reload the console and try again.",
        );
    }

    run_blocking(move || send(&path, body_json, Duration::from_secs(30))).await
}

pub fn observe(body: String) -> WriteHttpReply {
    send(OBSERVE, body, Duration::from_secs(2))
}

fn send(path: &str, body_json: String, timeout: Duration) -> WriteHttpReply {
    let (origin, token) = {
        let guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        (guard.origin.clone(), guard.write_token.clone())
    };
    let (Some(origin), Some(token)) = (origin, token) else {
        return error_reply(
            503,
            "server_unavailable",
            "The operator server is not connected.",
            "Restart the desktop host or wait for startup to complete.",
        );
    };

    let url = format!("{origin}{path}");
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .build()
        .new_agent();

    let response = agent
        .post(&url)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("X-Repo-Harness-Write-Token", &token)
        .send(&body_json);

    match response {
        Ok(mut res) => {
            let status = res.status().as_u16() as u32;
            let body = res.body_mut().read_to_string().unwrap_or_else(|err| {
                json!({
                    "error": {
                        "code": "invalid_response",
                        "message": format!("Failed to read server response: {err}"),
                        "next_action": "Retry the action.",
                    }
                })
                .to_string()
            });
            WriteHttpReply { status, body }
        }
        Err(err) => error_reply(
            502,
            "write_request_failed",
            &format!("Cannot reach operator server: {err}"),
            "Check that the operator server is running and retry.",
        ),
    }
}
