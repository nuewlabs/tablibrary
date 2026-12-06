// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::model::{
    LibraryError, PINNED_CATEGORY, find_workspace, is_pinned_tab, new_page_record,
    normalize_tags_array, workspace_tabs,
};
use crate::organizer::{
    CATEGORIZATION_GUIDELINES, apply_validated_plan, detect_domain_clusters,
    detect_exact_duplicates, sanitize_page_for_mcp, validate_mcp_plan,
};
use crate::query::{IsFlag, build_url_counts, parse_query, score_tab_with_workspaces};
use crate::storage::{Library, now_iso_utc};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use url::Url;

fn organization_plan_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "workspaceId": { "type": "string" },
            "summary": { "type": "string", "description": "Short 1-sentence summary of proposed changes" },
            "includeExactDuplicates": { "type": "boolean", "description": "Include locally detected exact-URL duplicates in removals (default true)" },
            "updates": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "libraryId": { "type": "string" },
                        "category": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["libraryId"]
                }
            },
            "removals": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "libraryId": { "type": "string" },
                        "duplicateOf": { "type": "string" },
                        "reason": { "type": "string" }
                    },
                    "required": ["libraryId"]
                }
            }
        },
        "required": ["workspaceId"],
        "additionalProperties": false
    })
}

const SUPPORTED_PROTOCOLS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18"];

pub struct McpServer {
    library: Library,
    port: u16,
    allow_writes: bool,
}

impl McpServer {
    pub fn new(library: Library, port: u16, allow_writes: bool) -> Self {
        Self {
            library,
            port,
            allow_writes,
        }
    }

    pub fn library(&self) -> &Library {
        &self.library
    }

    pub fn library_mut(&mut self) -> &mut Library {
        &mut self.library
    }

    pub fn handle_json_rpc(&mut self, line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                return Some(
                    json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": format!("Parse error: {err}") }
                    })
                    .to_string(),
                );
            }
        };

        let Some(id) = req.get("id").cloned() else {
            // JSON-RPC notifications have no `id` and expect no reply.
            return None;
        };
        let Some(method) = req.get("method").and_then(Value::as_str) else {
            return Some(rpc_error(
                id,
                -32600,
                "Invalid JSON-RPC request: missing method.",
            ));
        };
        let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

        let result = match method {
            "initialize" => Ok(self.handle_initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(self.handle_tools_list()),
            "tools/call" => self.handle_tools_call(&params),
            "prompts/list" => Ok(self.handle_prompts_list()),
            "prompts/get" => self.handle_prompts_get(&params),
            _ => {
                return Some(rpc_error(
                    id,
                    -32601,
                    &format!("Method not found: {method}"),
                ));
            }
        };

        Some(match result {
            Ok(val) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": val
            })
            .to_string(),
            Err((code, msg)) => rpc_error(id, code, &msg),
        })
    }

    fn handle_initialize(&self, params: &Value) -> Value {
        let requested = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("2024-11-05");
        let protocol = if SUPPORTED_PROTOCOLS.contains(&requested) {
            requested
        } else {
            "2024-11-05"
        };
        let write_mode = if self.allow_writes {
            "Direct writes (--allow-writes) and staged review are both enabled."
        } else {
            "Read/search and staged review are enabled (default safe mode). Use stage_organization_plan and give the user its reviewUrl."
        };
        json!({
            "protocolVersion": protocol,
            "capabilities": {
                "tools": { "listChanged": false },
                "prompts": { "listChanged": false }
            },
            "serverInfo": {
                "name": "tablibrary",
                "version": env!("CARGO_PKG_VERSION")
            },
            "instructions": format!(
                "TabLibrary local MCP server.\n{write_mode}\nWorkflow: list_workspaces -> get_workspace_summary -> get_workspace_pages (paginated) -> stage_organization_plan.\n\n{CATEGORIZATION_GUIDELINES}"
            )
        })
    }

    fn handle_tools_list(&self) -> Value {
        let mut tools = vec![
            json!({
                "name": "list_workspaces",
                "description": "List all active and archived TabLibrary workspaces with page counts.",
                "inputSchema": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "get_workspace_summary",
                "description": "Get category breakdown, top tags, triage/exact-duplicate counts, and non-search domain clusters (>= 3 pages) for a workspace.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspaceId": { "type": "string", "description": "Workspace ID (from list_workspaces)" }
                    },
                    "required": ["workspaceId"],
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "get_workspace_pages",
                "description": "Fetch paginated, privacy-sanitized pages in a workspace. Strips query params/hashes and excludes deterministic exact-URL duplicates by default.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspaceId": { "type": "string" },
                        "category": { "type": "string", "description": "Optional exact category filter" },
                        "onlyTriage": { "type": "boolean", "description": "Only return pages in Needs Review or Inbox (default false)" },
                        "stripQuery": { "type": "boolean", "description": "Strip URL query strings & hashes (default true)" },
                        "excludeExactDuplicates": { "type": "boolean", "description": "Exclude deterministic exact-URL duplicates (default true)" },
                        "offset": { "type": "integer", "minimum": 0, "description": "Pagination offset (default 0)" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 250, "description": "Page size (default 150, max 250)" }
                    },
                    "required": ["workspaceId"],
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "search_pages",
                "description": "Search saved pages across titles, hosts, tags, categories, and URL paths. Supports structured operators: tag:, site:/host:, cat:/category:, is:pinned|review|dupe|stale, and -term negation.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Search query with optional operators (tag:, site:, cat:, is:pinned|review|dupe|stale, -negation)" },
                        "workspaceId": { "type": "string", "description": "Optional workspace scope" },
                        "tag": { "type": "string", "description": "Optional tag filter" },
                        "stripQuery": { "type": "boolean", "description": "Strip URL query params & hashes (default true)" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max results (default 30)" }
                    },
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "stage_organization_plan",
                "description": "Validate an organization patch plan and save it as a staged draft for user review in the TabLibrary UI. Never mutates live pages directly.",
                "inputSchema": organization_plan_schema()
            }),
        ];

        if self.allow_writes {
            tools.push(json!({
                "name": "apply_organization_plan",
                "description": "Validate and apply an organization patch plan directly to a workspace after creating a labeled rollback snapshot (--allow-writes mode).",
                "inputSchema": organization_plan_schema()
            }));
            tools.push(json!({
                "name": "add_page",
                "description": "Add a single HTTP(S) bookmark to a workspace after creating a rollback snapshot (--allow-writes mode).",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspaceId": { "type": "string" },
                        "title": { "type": "string" },
                        "url": { "type": "string" },
                        "category": { "type": "string", "description": "Default: Inbox. Use \"Pinned\" to pin the page." },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "pinned": { "type": "boolean", "description": "Legacy alias: when true and no category is given, the page is placed in the \"Pinned\" category." }
                    },
                    "required": ["workspaceId", "title", "url"],
                    "additionalProperties": false
                }
            }));
        }

        json!({ "tools": tools })
    }

    fn handle_tools_call(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or((-32602, "tools/call requires a tool name.".to_string()))?;
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));

        let outcome = match name {
            "list_workspaces" => self.tool_list_workspaces(),
            "get_workspace_summary" => self.tool_get_workspace_summary(&args),
            "get_workspace_pages" => self.tool_get_workspace_pages(&args),
            "search_pages" => self.tool_search_pages(&args),
            "stage_organization_plan" => self.tool_stage_organization_plan(&args),
            "apply_organization_plan" => {
                if !self.allow_writes {
                    Err(LibraryError::Validation(
                        "Direct writes are disabled. Restart with `tablibrary mcp --allow-writes` or call stage_organization_plan instead.".into(),
                    ))
                } else {
                    self.tool_apply_organization_plan(&args)
                }
            }
            "add_page" => {
                if !self.allow_writes {
                    Err(LibraryError::Validation(
                        "Direct writes are disabled. Restart with `tablibrary mcp --allow-writes` to add pages.".into(),
                    ))
                } else {
                    self.tool_add_page(&args)
                }
            }
            _ => return Err((-32602, format!("Unknown tool: {name}"))),
        };

        match outcome {
            Ok(payload) => Ok(json!({
                "content": [{
                    "type": "text",
                    "text": serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into())
                }]
            })),
            Err(err) => Ok(json!({
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": err.to_string()
                }]
            })),
        }
    }

    fn tool_list_workspaces(&mut self) -> Result<Value, LibraryError> {
        let state = self.library.read()?;
        let workspaces = state.data["workspaces"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let tabs = state.data["tabs"].as_array().cloned().unwrap_or_default();

        let mut list = Vec::with_capacity(workspaces.len());
        for ws in workspaces {
            let ws_id = ws.get("id").and_then(Value::as_str).unwrap_or("");
            let ws_tabs: Vec<&Value> = tabs
                .iter()
                .filter(|t| t.get("workspaceId").and_then(Value::as_str) == Some(ws_id))
                .collect();
            let review_count = ws_tabs
                .iter()
                .filter(|t| {
                    matches!(
                        t.get("category").and_then(Value::as_str),
                        Some("Needs Review" | "Inbox")
                    )
                })
                .count();
            let pinned_count = ws_tabs.iter().filter(|t| is_pinned_tab(t)).count();
            list.push(json!({
                "id": ws_id,
                "name": ws.get("name").cloned().unwrap_or(Value::Null),
                "archived": ws.get("archived").and_then(Value::as_bool).unwrap_or(false),
                "pageCount": ws_tabs.len(),
                "triageCount": review_count,
                "pinnedCount": pinned_count
            }));
        }
        Ok(json!({ "workspaces": list }))
    }

    fn tool_get_workspace_summary(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let ws_id = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let state = self.library.read()?;
        let ws = find_workspace(&state.data, ws_id)?;
        let ws_name = ws.get("name").and_then(Value::as_str).unwrap_or(ws_id);
        let ws_tabs = workspace_tabs(&state.data, ws_id);

        let (exact_dups, unique_tabs) = detect_exact_duplicates(&ws_tabs);
        let mut cat_counts: HashMap<String, usize> = HashMap::new();
        let mut tag_counts: HashMap<String, usize> = HashMap::new();
        let mut triage_count = 0usize;

        for tab in &ws_tabs {
            let cat = tab
                .get("category")
                .and_then(Value::as_str)
                .unwrap_or("Needs Review");
            if cat == "Needs Review" || cat == "Inbox" {
                triage_count += 1;
            }
            *cat_counts.entry(cat.to_string()).or_default() += 1;
            if let Some(tags) = tab.get("tags").and_then(Value::as_array) {
                for tag in tags.iter().filter_map(Value::as_str) {
                    *tag_counts.entry(tag.to_string()).or_default() += 1;
                }
            }
        }

        let mut categories: Vec<(String, usize)> = cat_counts.into_iter().collect();
        categories.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let mut top_tags: Vec<(String, usize)> = tag_counts.into_iter().collect();
        top_tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        top_tags.truncate(40);

        let domain_clusters = detect_domain_clusters(&unique_tabs, 3);

        Ok(json!({
            "workspaceId": ws_id,
            "workspaceName": ws_name,
            "pageCount": ws_tabs.len(),
            "exactDuplicateCount": exact_dups.len(),
            "uniquePageCount": unique_tabs.len(),
            "triageCount": triage_count,
            "categories": categories.into_iter().map(|(name, count)| json!({ "name": name, "count": count })).collect::<Vec<_>>(),
            "topTags": top_tags.into_iter().map(|(tag, count)| json!({ "tag": tag, "count": count })).collect::<Vec<_>>(),
            "domainClusters": domain_clusters.into_iter().map(|(host, count)| json!({ "host": host, "count": count })).collect::<Vec<_>>(),
            "guidelines": CATEGORIZATION_GUIDELINES
        }))
    }

    fn tool_get_workspace_pages(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let ws_id = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let category_filter = args.get("category").and_then(Value::as_str);
        let only_triage = args
            .get("onlyTriage")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let strip_query = args
            .get("stripQuery")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let exclude_exact = args
            .get("excludeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(150)
            .clamp(1, 250) as usize;

        let state = self.library.read()?;
        let ws = find_workspace(&state.data, ws_id)?;
        let ws_name = ws.get("name").and_then(Value::as_str).unwrap_or(ws_id);
        let ws_tabs = workspace_tabs(&state.data, ws_id);

        let (exact_dups, scoped_pool) = if exclude_exact {
            detect_exact_duplicates(&ws_tabs)
        } else {
            (Vec::new(), ws_tabs)
        };

        let filtered: Vec<Value> = scoped_pool
            .into_iter()
            .filter(|tab| {
                let cat = tab
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or("Needs Review");
                if let Some(target_cat) = category_filter
                    && cat != target_cat
                {
                    return false;
                }
                !(only_triage && cat != "Needs Review" && cat != "Inbox")
            })
            .collect();

        let group_names = group_names_map(&state.data);
        let total = filtered.len();
        let slice: Vec<Value> = filtered
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|tab| sanitize_page_for_mcp(&tab, strip_query, Some(&group_names)))
            .collect();
        let next_offset = if offset + slice.len() < total {
            Some(offset + slice.len())
        } else {
            None
        };

        Ok(json!({
            "workspaceId": ws_id,
            "workspaceName": ws_name,
            "totalMatching": total,
            "offset": offset,
            "limit": limit,
            "nextOffset": next_offset,
            "stripQuery": strip_query,
            "exactDuplicatesExcluded": exact_dups.len(),
            "pages": slice
        }))
    }

    fn tool_search_pages(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let workspace_filter = args.get("workspaceId").and_then(Value::as_str);
        let tag_filter = args
            .get("tag")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('#').to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let strip_query = args
            .get("stripQuery")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(30)
            .clamp(1, 100) as usize;

        let state = self.library.read()?;
        let ws_names: HashMap<String, String> = state.data["workspaces"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|w| {
                        Some((
                            w.get("id")?.as_str()?.to_string(),
                            w.get("name")?.as_str()?.to_string(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut parsed = parse_query(query);
        // Notes are excluded from MCP by default; prevent agent queries from probing note contents.
        parsed.notes.clear();
        parsed.neg_notes.clear();
        for group in &mut parsed.states {
            group.retain(|&flag| flag != IsFlag::Note);
        }
        parsed.states.retain(|g| !g.is_empty());
        for group in &mut parsed.neg_states {
            group.retain(|&flag| flag != IsFlag::Note);
        }
        parsed.neg_states.retain(|g| !g.is_empty());
        if let Some(target_tag) = tag_filter {
            parsed.tags.push(vec![target_tag]);
            parsed.has_structured = true;
        }
        let group_names = group_names_map(&state.data);
        let scoped_tabs: Vec<Value> = state.data["tabs"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|tab| {
                        let ws_id = tab.get("workspaceId").and_then(Value::as_str).unwrap_or("");
                        workspace_filter.is_none_or(|target_ws| ws_id == target_ws)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let dupes = build_url_counts(&scoped_tabs);
        let mut hits: Vec<(i64, usize, Value)> = Vec::new();

        for (idx, tab) in scoped_tabs.iter().enumerate() {
            let ws_id = tab.get("workspaceId").and_then(Value::as_str).unwrap_or("");
            let score = score_tab_with_workspaces(tab, &parsed, &dupes, Some(&ws_names));
            if score <= 0 {
                continue;
            }
            let mut item = sanitize_page_for_mcp(tab, strip_query, Some(&group_names));
            if let Some(obj) = item.as_object_mut() {
                obj.insert("workspaceId".into(), json!(ws_id));
                obj.insert(
                    "workspaceName".into(),
                    json!(ws_names.get(ws_id).map(String::as_str).unwrap_or(ws_id)),
                );
            }
            hits.push((score, idx, item));
        }

        if !parsed.words.is_empty() {
            hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        }
        let total = hits.len();
        let matches: Vec<Value> = hits
            .into_iter()
            .take(limit)
            .map(|(_, _, item)| item)
            .collect();
        Ok(json!({
            "totalMatches": total,
            "stripQuery": strip_query,
            "matches": matches
        }))
    }

    fn tool_stage_organization_plan(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let ws_id = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let include_exact = args
            .get("includeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let state = self.library.read()?;
        let ws = find_workspace(&state.data, ws_id)?;
        let ws_name = ws.get("name").and_then(Value::as_str).unwrap_or(ws_id);
        let ws_tabs = workspace_tabs(&state.data, ws_id);

        let validated = validate_mcp_plan(&ws_tabs, args, include_exact)?;
        let summary = validated
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("MCP organization plan");
        let staged = self.library.stage_plan(ws_id, summary, &validated)?;

        let updates_count = validated["updates"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(0);
        let removals_count = validated["removals"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(0);
        let mut review = Url::parse(&format!("http://localhost:{}/", self.port))
            .map_err(|err| LibraryError::Other(err.to_string()))?;
        if let Ok(mut segments) = review.path_segments_mut() {
            segments.clear();
            segments.push("ws");
            segments.push(ws_id);
            segments.push("plans");
            segments.push(&staged.id);
        }
        let review_url = review.to_string();

        Ok(json!({
            "staged": true,
            "planId": staged.id,
            "workspaceId": ws_id,
            "workspaceName": ws_name,
            "summary": summary,
            "updatesCount": updates_count,
            "removalsCount": removals_count,
            "unchangedCount": validated["unchangedCount"],
            "reviewUrl": review_url
        }))
    }

    fn tool_apply_organization_plan(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let ws_id = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let include_exact = args
            .get("includeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let state = self.library.read()?;
        let ws = find_workspace(&state.data, ws_id)?;
        let ws_name = ws
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(ws_id)
            .to_string();
        let ws_tabs = workspace_tabs(&state.data, ws_id);

        let validated = validate_mcp_plan(&ws_tabs, args, include_exact)?;
        let (next_doc, updated_count, removed_count) =
            apply_validated_plan(&state.data, ws_id, &validated)?;
        if updated_count == 0 && removed_count == 0 {
            return Ok(json!({
                "applied": false,
                "workspaceId": ws_id,
                "updatedCount": 0,
                "removedCount": 0,
                "message": "No changes needed."
            }));
        }

        let snap_label = format!("Before MCP organize · {ws_name}");
        let saved = self
            .library
            .save_with_label(&next_doc, &state.version, Some(&snap_label))?;
        Ok(json!({
            "applied": true,
            "workspaceId": ws_id,
            "workspaceName": ws_name,
            "updatedCount": updated_count,
            "removedCount": removed_count,
            "snapshotId": saved.snapshot_id,
            "summary": validated["summary"]
        }))
    }

    fn tool_add_page(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let ws_id = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let title = args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LibraryError::Validation("title is required.".into()))?;
        let raw_url = args
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .ok_or_else(|| LibraryError::Validation("url is required.".into()))?;
        let parsed = Url::parse(raw_url)
            .map_err(|_| LibraryError::Validation("url must be a valid URL.".into()))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(LibraryError::Validation(
                "url must start with http:// or https://.".into(),
            ));
        }
        let category = args
            .get("category")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Inbox");
        let tags: Vec<String> = match args.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => normalize_tags_array(arr)?,
            Some(_) => {
                return Err(LibraryError::Validation(
                    "tags must be an array of strings.".into(),
                ));
            }
        };
        let pinned = args.get("pinned").and_then(Value::as_bool).unwrap_or(false);
        let explicit_category = args
            .get("category")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let category = match explicit_category {
            Some(c) if c.eq_ignore_ascii_case(PINNED_CATEGORY) => PINNED_CATEGORY,
            Some(c) => c,
            None if pinned => PINNED_CATEGORY,
            None => category,
        };

        let state = self.library.read()?;
        let _ = find_workspace(&state.data, ws_id)?;
        let mut next_doc = state.data.clone();
        let tabs = next_doc
            .get_mut("tabs")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| LibraryError::Validation("Library is missing tabs array.".into()))?;
        let (library_id, new_page) = new_page_record(
            ws_id,
            tabs.len(),
            raw_url,
            title,
            category,
            tags,
            &now_iso_utc(),
        );
        tabs.push(new_page);

        let saved =
            self.library
                .save_with_label(&next_doc, &state.version, Some("Before MCP add page"))?;
        Ok(json!({
            "added": true,
            "libraryId": library_id,
            "workspaceId": ws_id,
            "snapshotId": saved.snapshot_id
        }))
    }

    fn handle_prompts_list(&self) -> Value {
        json!({
            "prompts": [{
                "name": "organize_workspace",
                "description": "Guided workflow to deduplicate, categorize, and tag a TabLibrary workspace via MCP.",
                "arguments": [
                    {
                        "name": "workspace",
                        "description": "Optional workspace name or ID (if omitted, lists workspaces first)",
                        "required": false
                    },
                    {
                        "name": "goal",
                        "description": "cleanup | triage | dedupe-tag | regroup (default: cleanup)",
                        "required": false
                    },
                    {
                        "name": "groupWebSearches",
                        "description": "true or false: group kept Google/search URLs under Saved Searches (default: false)",
                        "required": false
                    },
                    {
                        "name": "flagJunkTabs",
                        "description": "true or false: flag broken/ephemeral login, OAuth redirect, 404, and blank tabs for removal (default: true)",
                        "required": false
                    }
                ]
            }]
        })
    }

    fn handle_prompts_get(&self, params: &Value) -> Result<Value, (i64, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or((-32602, "prompts/get requires a prompt name.".to_string()))?;
        if name != "organize_workspace" {
            return Err((-32602, format!("Unknown prompt: {name}")));
        }
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let ws = args
            .get("workspace")
            .and_then(Value::as_str)
            .unwrap_or("(ask or choose from list_workspaces)");
        let goal = args
            .get("goal")
            .and_then(Value::as_str)
            .unwrap_or("cleanup");
        let group_searches = args
            .get("groupWebSearches")
            .and_then(Value::as_str)
            .is_some_and(|v| v.eq_ignore_ascii_case("true"));
        let flag_junk = !args
            .get("flagJunkTabs")
            .and_then(Value::as_str)
            .is_some_and(|v| v.eq_ignore_ascii_case("false"));

        let submit_tool = if self.allow_writes {
            "stage_organization_plan (preferred for review) or apply_organization_plan"
        } else {
            "stage_organization_plan"
        };
        let search_pref = if group_searches {
            "Web searches preference: group kept search-engine tabs (Google, Bing, DuckDuckGo, Perplexity) under \"Saved Searches\"."
        } else {
            "Web searches preference: NEVER group search-engine tabs under \"Google\" or a generic search category; categorize each kept search page by the subject topic of its query."
        };
        let junk_pref = if flag_junk {
            "Ephemeral/junk preference: flag obvious broken SSO/login prompts, OAuth redirects, 404/Access Denied pages, or blank placeholders in removals (duplicateOf: null); keep merely old pages and tag them \"stale\"."
        } else {
            "Ephemeral/junk preference: do NOT flag broken/login pages for removal; only flag clear semantic duplicates."
        };

        let text = format!(
            "Organize my TabLibrary workspace.\nTarget workspace: {ws}\nGoal: {goal}\n{search_pref}\n{junk_pref}\n\nSteps:\n1. Call list_workspaces (if workspace ID is not yet known).\n2. Call get_workspace_summary to see weighted existing categories, tags, exact-URL duplicates, and domain clusters.\n3. Page through get_workspace_pages (use onlyTriage=true if goal=triage).\n4. Build updates (only changed pages) and removals following these rules:\n{CATEGORIZATION_GUIDELINES}\n- Reuse existing categories and concise lowercase tags (1-3 per page) when they fit.\n5. Submit the plan via {submit_tool} and share the reviewUrl or summary with me."
        );

        Ok(json!({
            "description": "Guided TabLibrary workspace organization via MCP",
            "messages": [{
                "role": "user",
                "content": {
                    "type": "text",
                    "text": text
                }
            }]
        }))
    }
}

fn group_names_map(doc: &Value) -> HashMap<i64, String> {
    doc.get("groups")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|g| {
                    let id = g.get("id")?.as_i64()?;
                    let title = g.get("title")?.as_str()?.trim();
                    if title.is_empty() {
                        None
                    } else {
                        Some((id, title.to_string()))
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn rpc_error(id: Value, code: i64, message: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
    .to_string()
}

pub fn run_stdio_loop(server: &mut McpServer) -> Result<(), LibraryError> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line_result in stdin.lock().lines() {
        let line = line_result?;
        if let Some(reply) = server.handle_json_rpc(&line) {
            out.write_all(reply.as_bytes())?;
            out.write_all(b"\n")?;
            out.flush()?;
        }
    }
    Ok(())
}

pub fn render_mcp_config_snippet(exe_path: &Path, allow_writes: bool) -> String {
    let mut args = vec!["mcp"];
    if allow_writes {
        args.push("--allow-writes");
    }
    let doc = json!({
        "mcpServers": {
            "tablibrary": {
                "command": exe_path.display().to_string(),
                "args": args
            }
        }
    });
    serde_json::to_string_pretty(&doc).unwrap_or_else(|_| "{}".into())
}
