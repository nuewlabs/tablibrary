// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::{LibraryDocument, Page};
use crate::model::{LibraryError, is_triage_category};
use crate::organizer::{
    CATEGORIZATION_GUIDELINES, apply_validated_plan, detect_domain_clusters,
    detect_exact_duplicates, sanitize_page_for_mcp, validate_mcp_plan,
};
use crate::pages::{NewPage, PageSearch, add_page, search_pages, workspace_names};
use crate::storage::{Library, LibraryState};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use url::Url;

mod sign_in;

pub use self::sign_in::{AgentSignIn, UrlOpener};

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
    agent_sign_in: Option<AgentSignIn>,
    client_name: String,
}

impl McpServer {
    pub fn new(library: Library, port: u16, allow_writes: bool) -> Self {
        Self {
            library,
            port,
            allow_writes,
            agent_sign_in: None,
            client_name: String::new(),
        }
    }

    /// Offers the sign_in_to_page tool backed by this vault.
    pub fn with_agent_sign_in(mut self, agent_sign_in: AgentSignIn) -> Self {
        self.agent_sign_in = Some(agent_sign_in);
        self
    }

    /// The library without the workspaces kept out of AI. Every tool reads
    /// through this, so none can mention or reach a hidden one.
    fn read_visible(&mut self) -> Result<LibraryState, LibraryError> {
        let mut state = self.library.read()?;
        state.data = state.data.visible_to_ai();
        Ok(state)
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

    fn handle_initialize(&mut self, params: &Value) -> Value {
        self.client_name = params
            .pointer("/clientInfo/name")
            .and_then(Value::as_str)
            .map(|name| {
                name.chars()
                    .filter(|c| !c.is_control())
                    .take(60)
                    .collect::<String>()
                    .trim()
                    .to_string()
            })
            .unwrap_or_default();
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
                "version": crate::VERSION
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
                "description": "List TabLibrary workspaces with page counts. Workspaces the user keeps out of AI are not listed.",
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
                        "title": { "type": "string", "description": "Default: the URL." },
                        "url": { "type": "string" },
                        "category": { "type": "string", "description": "Default: Inbox. Use \"Pinned\" to pin the page." },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "pinned": { "type": "boolean", "description": "Legacy alias: when true and no category is given, the page is placed in the \"Pinned\" category." }
                    },
                    "required": ["workspaceId", "url"],
                    "additionalProperties": false
                }
            }));
        }

        if self.agent_sign_in.is_some() {
            tools.push(json!({
                "name": "sign_in_to_page",
                "description": "Sign the user in to a saved page with its linked TabLibrary login. Opens the page in the user's browser; the user approves with Touch ID or Windows Hello, and the browser extension fills and submits the form. You never receive the username or password. Works only for libraries the user enabled for agent sign-in. Returns signedIn, status (signed-in, failed, expired, or pending), and a message; when pending, call get_sign_in_status with the requestId.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "pageId": { "type": "string", "description": "The page's libraryId (from search_pages or get_workspace_pages)" },
                        "entryId": { "type": "string", "description": "Which linked login to use when the page has several; the error lists them" }
                    },
                    "required": ["pageId"],
                    "additionalProperties": false
                }
            }));
            tools.push(json!({
                "name": "get_sign_in_status",
                "description": "Keep waiting for a sign_in_to_page request that returned status pending.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "requestId": { "type": "string" }
                    },
                    "required": ["requestId"],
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
            "sign_in_to_page" => self.tool_sign_in_to_page(&args),
            "get_sign_in_status" => self.tool_get_sign_in_status(&args),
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

    fn tool_sign_in_to_page(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let page_id = args
            .get("pageId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LibraryError::Validation("pageId is required.".into()))?;
        let entry_id = args
            .get("entryId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let state = self.read_visible()?;
        let agent_sign_in = self.agent_sign_in.as_ref().ok_or_else(|| {
            LibraryError::Validation("Agent sign-in is unavailable in this MCP server.".into())
        })?;
        let agent = if self.client_name.is_empty() {
            "An AI agent"
        } else {
            &self.client_name
        };
        agent_sign_in.start(
            &state.data,
            agent,
            page_id,
            entry_id,
            sign_in::WAIT_PER_CALL,
        )
    }

    fn tool_get_sign_in_status(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let request_id = args
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LibraryError::Validation("requestId is required.".into()))?;
        let state = self.read_visible()?;
        let agent_sign_in = self.agent_sign_in.as_ref().ok_or_else(|| {
            LibraryError::Validation("Agent sign-in is unavailable in this MCP server.".into())
        })?;
        agent_sign_in.check_visible(&state.data, request_id)?;
        agent_sign_in.wait(request_id, sign_in::WAIT_PER_CALL)
    }

    fn tool_list_workspaces(&mut self) -> Result<Value, LibraryError> {
        let state = self.read_visible()?;
        let doc = &state.data;
        let list: Vec<Value> = doc
            .workspaces
            .iter()
            .map(|ws| {
                let pages: Vec<&Page> = doc.workspace_pages(&ws.id).collect();
                json!({
                    "id": ws.id,
                    "name": ws.name,
                    "archived": ws.archived,
                    "pageCount": pages.len(),
                    "triageCount": pages.iter().filter(|p| is_triage_category(&p.category)).count(),
                    "pinnedCount": pages.iter().filter(|p| p.is_pinned()).count()
                })
            })
            .collect();
        Ok(json!({ "workspaces": list }))
    }

    fn tool_get_workspace_summary(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let handle = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let state = self.read_visible()?;
        let ws = state.data.workspace(handle)?;
        let ws_tabs: Vec<&Page> = state.data.workspace_pages(&ws.id).collect();

        let (exact_dups, unique_tabs) = detect_exact_duplicates(&ws_tabs);
        let mut cat_counts: HashMap<&str, usize> = HashMap::new();
        let mut tag_counts: HashMap<&str, usize> = HashMap::new();
        for page in &ws_tabs {
            *cat_counts.entry(page.category.as_str()).or_default() += 1;
            for tag in &page.tags {
                *tag_counts.entry(tag.as_str()).or_default() += 1;
            }
        }
        let triage_count = ws_tabs
            .iter()
            .filter(|page| is_triage_category(&page.category))
            .count();

        let mut categories: Vec<(&str, usize)> = cat_counts.into_iter().collect();
        categories.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));

        let mut top_tags: Vec<(&str, usize)> = tag_counts.into_iter().collect();
        top_tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
        top_tags.truncate(40);

        let domain_clusters = detect_domain_clusters(&unique_tabs, 3);

        Ok(json!({
            "workspaceId": ws.id,
            "workspaceName": ws.name,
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
        let handle = args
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

        let state = self.read_visible()?;
        let ws = state.data.workspace(handle)?;
        let ws_tabs: Vec<&Page> = state.data.workspace_pages(&ws.id).collect();

        let (exact_dups, scoped_pool) = if exclude_exact {
            detect_exact_duplicates(&ws_tabs)
        } else {
            (Vec::new(), ws_tabs)
        };

        let filtered: Vec<&Page> = scoped_pool
            .into_iter()
            .filter(|page| {
                category_filter.is_none_or(|target| page.category == target)
                    && (!only_triage || is_triage_category(&page.category))
            })
            .collect();

        let group_names = group_names_map(&state.data);
        let total = filtered.len();
        let slice: Vec<Value> = filtered
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|page| sanitize_page_for_mcp(page, strip_query, Some(&group_names)))
            .collect();
        let next_offset = if offset + slice.len() < total {
            Some(offset + slice.len())
        } else {
            None
        };

        Ok(json!({
            "workspaceId": ws.id,
            "workspaceName": ws.name,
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
        let strip_query = args
            .get("stripQuery")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(30)
            .clamp(1, 100) as usize;
        let search = PageSearch {
            query: args.get("query").and_then(Value::as_str).unwrap_or(""),
            workspace_id: args.get("workspaceId").and_then(Value::as_str),
            tag: args.get("tag").and_then(Value::as_str),
            // Notes stay private from agents: never searched or filterable.
            include_notes: false,
            ..PageSearch::default()
        };

        let state = self.read_visible()?;
        let ws_names = workspace_names(&state.data);
        let group_names = group_names_map(&state.data);
        let hits = search_pages(&state.data, &search);
        let total = hits.len();
        let matches: Vec<Value> = hits
            .into_iter()
            .take(limit)
            .map(|page| {
                let ws_id = page.workspace_id.as_str();
                let mut item = sanitize_page_for_mcp(page, strip_query, Some(&group_names));
                item["workspaceId"] = json!(ws_id);
                item["workspaceName"] =
                    json!(ws_names.get(ws_id).map(String::as_str).unwrap_or(ws_id));
                item
            })
            .collect();
        Ok(json!({
            "totalMatches": total,
            "stripQuery": strip_query,
            "matches": matches
        }))
    }

    fn tool_stage_organization_plan(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let handle = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let include_exact = args
            .get("includeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let state = self.read_visible()?;
        let ws = state.data.workspace(handle)?;
        let (ws_id, ws_name) = (ws.id.as_str(), ws.name.as_str());
        let ws_tabs: Vec<&Page> = state.data.workspace_pages(ws_id).collect();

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
        let handle = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))?;
        let include_exact = args
            .get("includeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let state = self.read_visible()?;
        let ws = state.data.workspace(handle)?;
        let (ws_id, ws_name) = (ws.id.as_str(), ws.name.as_str());
        let ws_tabs: Vec<&Page> = state.data.workspace_pages(ws_id).collect();

        let validated = validate_mcp_plan(&ws_tabs, args, include_exact)?;
        let (next_doc, updated_count, removed_count) =
            apply_validated_plan(&self.library.read()?.data, ws_id, &validated)?;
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
        let obj = args.as_object().ok_or_else(|| {
            LibraryError::Validation("add_page arguments must be an object.".into())
        })?;
        if obj.contains_key("notesMarkdown") {
            return Err(LibraryError::Validation(
                "Notes cannot be written through MCP.".into(),
            ));
        }
        let request = NewPage::from_json(obj)?;
        ensure_web_url(&request.url)?;
        let state = self.read_visible()?;
        let ws_id = state.data.workspace(ws_id)?.id.as_str();
        let added = add_page(
            &mut self.library,
            ws_id,
            &request,
            // Refuses the write if the library was kept out of AI meanwhile.
            &[&state.version],
            "Before MCP add page",
        )?;
        Ok(json!({
            "added": true,
            "libraryId": added.library_id,
            "workspaceId": ws_id,
            "snapshotId": added.snapshot_id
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

fn group_names_map(doc: &LibraryDocument) -> HashMap<i64, String> {
    doc.groups
        .iter()
        .filter_map(|group| {
            let title = group.title()?.trim();
            (!title.is_empty()).then(|| (group.id, title.to_string()))
        })
        .collect()
}

/// Agents may only add web pages, not browser, extension, or file pages.
fn ensure_web_url(raw_url: &str) -> Result<(), LibraryError> {
    let raw_url = raw_url.trim();
    if raw_url.is_empty() {
        return Err(LibraryError::Validation("url is required.".into()));
    }
    let parsed = Url::parse(raw_url)
        .map_err(|_| LibraryError::Validation("url must be a valid URL.".into()))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(LibraryError::Validation(
            "url must start with http:// or https://.".into(),
        ));
    }
    Ok(())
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
