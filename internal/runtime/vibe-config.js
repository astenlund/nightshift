'use strict';

// Vibe 3.2.1's effective configuration as export.json records it, classified key by key from the 3.2.1 configuration schema
// (`vibe config schema`). COMPARED_DEFAULTS holds each compared key's built-in default as recorded (the launcher's own values replace
// some of them, in vibe.js); ALLOWLISTED_KEYS are keys that cannot change the reviewer's instructions, tools, agents, prompts, model or
// endpoint, whatever their value: terminal-interface, operational, output-limit and logging keys, and catalog and provider entries
// other than the active model's. Keys that bear on approvals, plugins, subagents, worktrees or file access outside the working
// directory are compared, and so are the client certificate settings, which bear on the endpoint. models and providers are compared
// per entry. disabled_tools records the two tools Vibe's headless client disables on every run, and tools the write and edit
// permissions of the default approval policy. installed_agents, which 3.2.1 retires and no longer exports, is not a key here.

const COMPARED_DEFAULTS = Object.freeze({
  "active_model": "",
  "agent_paths": [],
  "allowed_models": [],
  "approval_timeout_seconds": null,
  "auto_worktree": false,
  "bypass_tool_permissions": false,
  "catalog_default_model": "",
  "catalog_model_aliases": {},
  "catalog_recommended_model": "",
  "client_cert": null,
  "client_key": null,
  "client_key_passphrase": null,
  "compaction_model": null,
  "compaction_prompt_id": "compact",
  "connectors": [],
  "console_base_url": "https://console.mistral.ai",
  "default_agent": "default",
  "default_approval_policy": "accept-edits",
  "disabled_agents": [],
  "disabled_plugins": [],
  "disabled_skills": [],
  "disabled_tools": [
    "ask_user_question",
    "cron"
  ],
  "enable_auto_approve": true,
  "enable_background_processes": true,
  "enable_builtin_models": true,
  "enable_connectors": true,
  "enable_mcp": true,
  "enable_model_catalog": true,
  "enable_pr_monitoring": true,
  "enable_subagents": true,
  "enable_system_trust_store": true,
  "enable_telemetry": true,
  "enabled_agents": [],
  "enabled_plugins": [],
  "enabled_skills": [],
  "enabled_tools": [],
  "experimental_enable_document_library_connector": false,
  "experimental_enable_mistral_mcp_connector": false,
  "experimental_enable_pr_auto_fix": false,
  "experimental_enable_registry_skills": false,
  "experimental_enable_remote_plugins": false,
  "experimental_local_runtime_session_api": true,
  "experimental_target_runtime": false,
  "experiments": {
    "enable": true,
    "api_host": "https://experiments.mistral.services/",
    "client_key": "sdk-OE8yJgTXZY6tj"
  },
  "include_commit_signature": true,
  "include_model_info": true,
  "include_project_context": true,
  "include_prompt_detail": true,
  "managed_shell_tools_enabled": false,
  "max_concurrent_subagents": 32,
  "max_subagents": 32,
  "mcp_servers": [],
  "outside_workdir": "ask",
  "project_context": {
    "default_commit_count": 5,
    "timeout_seconds": 2
  },
  "skill_paths": [],
  "smart_approve_available": false,
  "smart_approve_in_app_server": false,
  "strict_config": false,
  "system_prompt_behavior": "",
  "system_prompt_id": "cli",
  "title_prompt_id": "session_title",
  "tools": {
    "write_file": {
      "permission": "always"
    },
    "edit": {
      "permission": "always"
    }
  },
  "utility_models": {
    "title": "",
    "smart_approve": "",
    "prompt_suggestion": ""
  },
  "vibe_base_url": "https://chat.mistral.ai",
  "vibe_code_sessions_base_url": "https://chat.mistral.ai",
  "vision_model": null,
  "worktree_copy_on_write": true
});

const ALLOWLISTED_KEYS = Object.freeze(["active_transcribe_model","active_tts_model","agent_max_output_tokens","api_connect_timeout","api_pool_timeout","api_retry_max_elapsed_time","api_stream_idle_timeout","api_timeout","api_write_timeout","applied_migrations","ask_confirmation_on_exit","auto_compact_threshold","autocopy_to_clipboard","collapse_turn_details","compaction_max_output_tokens","compaction_reasoning_limit_tokens","context_warnings","cursor_blink","disable_selection_animation","disable_welcome_banner_animation","displayed_workdir","enable_auto_update","enable_file_autocomplete","enable_mouse_capture","enable_notifications","enable_otel","enable_sticky_prompt","enable_update_checks","enable_user_hints","experimental_enable_bash_descriptions","experimental_enable_storage_usage","experimental_enable_tab_status","file_watcher_for_autocomplete","keep_awake","log_level","max_goal_token_budget","narrator_enabled","otel_endpoint","otel_redaction","output_limit_retries","raise_on_compaction_failure","session_logging","show_dangerous_directory_warning","show_greeting","show_subagent_status_list","show_thinking_nodes","theme","transcribe_models","transcribe_providers","tts_models","tts_providers","vim_keybindings","voice_mode_enabled","worktree_limit"]);

// These schema objects have named members. The remaining compared objects are open-ended value maps.
const FIXED_SHAPE_KEYS = Object.freeze(['utility_models', 'project_context', 'experiments']);

// Keys compared per entry: the active model's entry in models and its provider's entry in providers.
const PER_ENTRY_KEYS = Object.freeze(['models', 'providers']);

// The subkeys of the active model's entry that are compared. Its display name, prices and auto-compact threshold, which Vibe copies
// from an operational top-level setting into every entry, are not.
const MODEL_ENTRY_COMPARED = Object.freeze(["name", "provider", "alias", "temperature", "top_p", "max_output_tokens", "thinking", "thinking_levels", "supports_images", "max_context_length", "requires"]);
const MODEL_ENTRY_ALLOWLISTED = Object.freeze(["display_name", "input_price", "output_price", "cached_input_price", "auto_compact_threshold"]);

// Built-in provider entries, keyed by provider name; the active model's provider entry is compared subkey by subkey.
const PROVIDER_DEFAULTS = Object.freeze({ mistral: Object.freeze({
  "name": "mistral",
  "api_base": "https://api.mistral.ai/v1",
  "api_key_env_var": "MISTRAL_API_KEY",
  "browser_auth_base_url": "https://console.mistral.ai",
  "browser_auth_api_base_url": "https://console.mistral.ai/api",
  "browser_auth_allow_origin_rewrite": false,
  "preserve_api_base": false,
  "api_style": "openai",
  "backend": "mistral",
  "reasoning_field_name": "reasoning_content",
  "emits_finish_reason": true,
  "tool_result_images": null,
  "project_id": "",
  "region": "",
  "extra_headers": {},
  "credential_command": []
}) });

module.exports = { ALLOWLISTED_KEYS, COMPARED_DEFAULTS, FIXED_SHAPE_KEYS, MODEL_ENTRY_ALLOWLISTED, MODEL_ENTRY_COMPARED, PER_ENTRY_KEYS, PROVIDER_DEFAULTS };
