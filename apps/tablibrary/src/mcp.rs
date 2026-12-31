// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::{LibraryDocument, Page};
use crate::model::{LibraryError, is_triage_category};
use crate::organize::{
    self, Checked, Decisions, Progress, RULES, Scope, active_library, apply_review, build_review,
};
use crate::organizer::{detect_domain_clusters, detect_exact_duplicates, sanitize_page_for_mcp};
use crate::pages::{NewPage, PageSearch, add_page, search_pages, workspace_names};
use crate::storage::runs::{Run, RunKind};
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
            "includeExactDuplicates": { "type": "boolean", "description": "When applying, also remove exact-URL duplicates (default true). Review always lists them." },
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
        // Only shown to the user, so a busy database must not stop the app.
        if let Err(err) = self.library.record_ai_client(&self.client_name) {
            eprintln!("Could not record the connection: {err}");
        }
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
            "Direct writes (--allow-writes) and reviewed organizing are both enabled."
        } else {
            "Reading and reviewed organizing are enabled (default safe mode). The user approves every change."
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
                "TabLibrary local MCP server.\n{write_mode}\nTo organize: call next_organize_batch, answer with submit_organize_batch, and repeat until it returns a reviewUrl for the user.\n\n{RULES}"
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
                "name": "next_organize_batch",
                "description": "Get the next pages to organize, with the rules and approved category names. Continues the open run, or starts one for the given libraries. Nothing changes until the user approves it in TabLibrary.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspaceIds": { "type": "array", "items": { "type": "string" }, "description": "Libraries for a new run (default: all). Ignored while a run is open." },
                        "scope": { "type": "string", "enum": ["new", "all"], "description": "For a new run: only pages in Inbox and Needs Review (new, default), or every page (all)" },
                        "note": { "type": "string", "description": "For a new run: the user's own guidance" }
                    },
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "submit_organize_batch",
                "description": "Answer a batch from next_organize_batch. Returns any invalid items to correct and send again, the progress, and a reviewUrl once every page has an answer.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "pages": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "id": { "type": "string" },
                                    "category": { "type": ["string", "null"], "description": "null when nothing fits" },
                                    "tags": { "type": "array", "items": { "type": "string" } },
                                    "remove": { "type": "boolean" },
                                    "duplicateOf": { "type": "string", "description": "id of the page this one repeats" },
                                    "reason": { "type": "string" }
                                },
                                "required": ["id"]
                            }
                        },
                        "sameNames": {
                            "type": "array",
                            "description": "Local categories that mean the same as a shared one",
                            "items": {
                                "type": "object",
                                "properties": { "name": { "type": "string" }, "same": { "type": "string" } },
                                "required": ["name", "same"]
                            }
                        }
                    },
                    "required": ["pages"],
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "stage_organization_plan",
                "description": "Send a finished plan for one workspace to the user for review. Prefer next_organize_batch, which hands out the pages. Never changes pages directly.",
                "inputSchema": organization_plan_schema()
            }),
        ];

        if self.allow_writes {
            tools.push(json!({
                "name": "apply_organization_plan",
                "description": "Apply filing into existing category names directly, after saving a restore point (--allow-writes mode). New category names and suggested removals wait for the user's review.",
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
            "next_organize_batch" => self.tool_next_organize_batch(&args),
            "submit_organize_batch" => self.tool_submit_organize_batch(&args),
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
            "sharedCategories": organize::shared_list(&state.data),
            "guidelines": RULES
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

    fn review_url(&self, run_id: &str) -> String {
        format!("http://localhost:{}/organize/{run_id}", self.port)
    }

    fn open_run(&mut self) -> Result<(LibraryDocument, Option<Run>), LibraryError> {
        let (doc, runs) = organize::load_runs(&mut self.library)?;
        let open = runs.into_iter().find(|run| run.kind == RunKind::Batches);
        Ok((doc, open))
    }

    /// Adds the review link once every page has an answer.
    fn run_status(&self, progress: &Progress) -> Value {
        let mut out = json!({
            "progress": {
                "answered": progress.answered,
                "total": progress.total,
                "libraries": progress.libraries
            },
            "complete": progress.ready
        });
        if progress.ready {
            out["reviewUrl"] = json!(self.review_url(&progress.id));
            out["message"] = json!(
                "Every page has an answer. Give the user the reviewUrl to approve the changes."
            );
        }
        out
    }

    fn tool_next_organize_batch(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let (mut doc, open) = self.open_run()?;
        let run = match open {
            Some(run) => run,
            None => {
                let ids: Option<Vec<String>> = match args.get("workspaceIds") {
                    None | Some(Value::Null) => None,
                    Some(ids) => Some(serde_json::from_value(ids.clone()).map_err(|_| {
                        LibraryError::Validation("workspaceIds must be a list of text.".into())
                    })?),
                };
                let scope: Scope = match args.get("scope") {
                    None | Some(Value::Null) => Scope::New,
                    Some(scope) => serde_json::from_value(scope.clone()).map_err(|_| {
                        LibraryError::Validation("scope must be \"new\" or \"all\".".into())
                    })?,
                };
                let note = args.get("note").and_then(Value::as_str).unwrap_or("");
                let run =
                    organize::start_run(&mut self.library, ids.as_deref(), scope, note, false)?;
                doc = self.library.read()?.data;
                run
            }
        };
        let mut out = self.run_status(&organize::progress(&doc, &run));
        if let Some(batch) = organize::next_batch(&doc, &run) {
            out["instructions"] = json!(organize::batch_instructions());
            out["batch"] = batch;
        }
        Ok(out)
    }

    fn tool_submit_organize_batch(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let (doc, open) = self.open_run()?;
        let run = open.ok_or_else(|| {
            LibraryError::NotFound(
                "No organize run is open. Call next_organize_batch first.".into(),
            )
        })?;
        let body = args.as_object().cloned().unwrap_or_default();
        let checked = organize::submit(&mut self.library, &doc, &run, &body)?;
        let run = self.library.run(&run.id)?;
        let mut out = self.run_status(&organize::progress(&doc, &run));
        out["result"] = serde_json::to_value(&checked)?;
        if !checked.invalid.is_empty() {
            out["message"] = json!("Correct the items in result.invalid and submit those again.");
        }
        Ok(out)
    }

    fn tool_stage_organization_plan(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let (doc, _, checked, run) = self.checked_plan(args)?;
        let ws = doc.workspace(plan_workspace(args)?)?;
        if run.pages.is_empty() {
            return Err(rejected_plan(&checked));
        }
        let review = build_review(&doc, Some(&run), None);
        let staged = self
            .library
            .create_run(RunKind::Plan, &run.note, run.pages, false)?;
        Ok(json!({
            "staged": true,
            "planId": staged.id,
            "workspaceId": ws.id,
            "workspaceName": ws.name,
            "updatesCount": review.filing_count(),
            "removalsCount": review.suggested_removals.len() + review.exact_duplicates.len(),
            "newCategories": review.new_category_names(),
            "noClearFitCount": review.no_clear_fit.len(),
            "invalid": checked.invalid,
            "corrected": checked.corrected,
            "reviewUrl": self.review_url(&staged.id)
        }))
    }

    /// Checks a one-workspace plan without saving it.
    fn checked_plan(
        &mut self,
        args: &Value,
    ) -> Result<(LibraryDocument, String, Checked, Run), LibraryError> {
        let state = self.library.read()?;
        let visible = state.data.visible_to_ai();
        let ws_id = &active_library(&visible, plan_workspace(args)?)?.id;
        let body = args.as_object().cloned().unwrap_or_default();
        let (pages, checked) = organize::plan_answers(&state.data, ws_id, &body)?;
        let run = Run {
            id: String::new(),
            kind: RunKind::Plan,
            created_at: String::new(),
            note: args
                .get("summary")
                .and_then(Value::as_str)
                .map(|summary| crate::organizer::truncate_chars(summary.trim(), 280))
                .unwrap_or_default(),
            pages,
            same_names: Vec::new(),
        };
        Ok((state.data, state.version, checked, run))
    }

    fn tool_apply_organization_plan(&mut self, args: &Value) -> Result<Value, LibraryError> {
        let (mut doc, version, checked, run) = self.checked_plan(args)?;
        let ws = doc.workspace(plan_workspace(args)?)?;
        let (ws_id, ws_name) = (ws.id.clone(), ws.name.clone());
        if run.pages.is_empty() && !checked.invalid.is_empty() {
            return Err(rejected_plan(&checked));
        }
        // Built for the workspace, so its duplicates count without any update.
        let mut review = build_review(&doc, None, Some(std::slice::from_ref(&ws_id)));
        if !run.pages.is_empty() {
            review = build_review(&doc, Some(&run), None);
        }
        let include_exact = args
            .get("includeExactDuplicates")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let decisions = Decisions {
            pages: review
                .filing
                .iter()
                .flat_map(|group| &group.pages)
                .map(|item| item.library_id.clone())
                .collect(),
            remove: review
                .exact_duplicates
                .iter()
                .filter(|_| include_exact)
                .map(|item| item.library_id.clone())
                .collect(),
            ..Decisions::default()
        };
        let applied = apply_review(&mut doc, &review, &decisions)?;
        let mut out = json!({
            "applied": !applied.is_empty(),
            "workspaceId": ws_id,
            "workspaceName": ws_name,
            "updatedCount": applied.filed,
            "removedCount": applied.removed,
            "noClearFitCount": review.no_clear_fit.len(),
            "invalid": checked.invalid,
            "corrected": checked.corrected
        });
        if !applied.is_empty() {
            let label = format!("Before MCP organize · {ws_name}");
            let saved = self.library.save_with_label(&doc, &version, Some(&label))?;
            out["snapshotId"] = json!(saved.snapshot_id);
        }

        // New names and removals the AI chose are the person's to approve.
        let waiting = review.needs_approval();
        let pages: Vec<_> = run
            .pages
            .into_iter()
            .filter(|page| {
                waiting.contains(page.library_id.as_str()) && doc.page(&page.library_id).is_some()
            })
            .collect();
        if !pages.is_empty() {
            out["waitingForReview"] = json!(pages.len());
            let staged = self
                .library
                .create_run(RunKind::Plan, &run.note, pages, false)?;
            out["newCategories"] = json!(review.new_category_names());
            out["reviewUrl"] = json!(self.review_url(&staged.id));
        }
        Ok(out)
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
                "description": "Categorize and tag saved pages in batches, then review the changes in TabLibrary.",
                "arguments": [
                    {
                        "name": "workspace",
                        "description": "Optional workspace name or ID (default: all)",
                        "required": false
                    },
                    {
                        "name": "scope",
                        "description": "new (Inbox and Needs Review, default) or all",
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
        let text = |key: &str| {
            args.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        };
        let target = text("workspace").map_or_else(
            || "Libraries: all of them.".to_string(),
            |ws| {
                format!(
                    "Library: {ws} (find its ID with list_workspaces and pass it in workspaceIds)."
                )
            },
        );
        let scope = if text("scope") == Some("all") {
            "all"
        } else {
            "new"
        };
        let text = format!(
            "Organize my TabLibrary pages.\n{target}\n\nSteps:\n1. Call next_organize_batch with scope \"{scope}\". It continues my open run if I already started one.\n2. Choose a category and tags for every page in the batch, following these rules, and send them with submit_organize_batch. Correct and resend any invalid items.\n3. Repeat until the reply has a reviewUrl, then give me that link. I approve the changes in TabLibrary.\n\n{RULES}"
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

fn plan_workspace(args: &Value) -> Result<&str, LibraryError> {
    args.get("workspaceId")
        .and_then(Value::as_str)
        .ok_or_else(|| LibraryError::Validation("workspaceId is required.".into()))
}

fn rejected_plan(checked: &Checked) -> LibraryError {
    let reasons: Vec<String> = checked
        .invalid
        .iter()
        .take(20)
        .map(|item| format!("{}: {}", item.id, item.reason))
        .collect();
    LibraryError::Validation(if reasons.is_empty() {
        "The plan changes no page.".into()
    } else {
        format!("No item in the plan is valid. {}", reasons.join("; "))
    })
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
    let mut args = vec!["mcp".to_string()];
    if allow_writes {
        args.push("--allow-writes".into());
    }
    render_config(exe_path, &args)
}

fn render_config(exe_path: &Path, args: &[String]) -> String {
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

/// Ready-made setup for connecting an AI app to one running service.
pub struct AiSetup {
    /// The `mcpServers` JSON most apps take.
    pub config: String,
    /// The same as a Claude Code command.
    pub claude_code_command: String,
}

/// `data_dir` and `port` are given only when they are not the defaults, so
/// the app reaches the same library and links open in the same dashboard.
pub fn ai_setup(exe_path: &Path, data_dir: Option<&Path>, port: Option<u16>) -> AiSetup {
    let mut args = vec!["mcp".to_string()];
    if let Some(dir) = data_dir {
        args.extend(["--data-dir".into(), dir.display().to_string()]);
    }
    if let Some(port) = port {
        args.extend(["--port".into(), port.to_string()]);
    }
    let command = std::iter::once(&exe_path.display().to_string())
        .chain(&args)
        .map(|arg| quoted(arg))
        .collect::<Vec<_>>()
        .join(" ");
    AiSetup {
        config: render_config(exe_path, &args),
        claude_code_command: format!("claude mcp add --scope user tablibrary -- {command}"),
    }
}

/// Quotes a shell word. Single quotes keep backslashes, `$`, and spaces as
/// they are in PowerShell and POSIX shells alike.
fn quoted(arg: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "-_./:".contains(c);
    if arg.chars().all(plain) {
        arg.to_string()
    } else if cfg!(windows) {
        format!("'{}'", arg.replace('\'', "''"))
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_names_a_custom_data_folder_and_port() {
        let exe = Path::new("/Applications/My Apps/tablibrary");
        let plain = ai_setup(exe, None, None);
        let config: Value = serde_json::from_str(&plain.config).unwrap();
        let entry = &config["mcpServers"]["tablibrary"];
        assert_eq!(entry["command"], "/Applications/My Apps/tablibrary");
        assert_eq!(entry["args"], json!(["mcp"]));
        assert_eq!(
            plain.claude_code_command,
            "claude mcp add --scope user tablibrary -- '/Applications/My Apps/tablibrary' mcp"
        );
        let custom = ai_setup(exe, Some(Path::new("/data")), Some(9000));
        let config: Value = serde_json::from_str(&custom.config).unwrap();
        assert_eq!(
            config["mcpServers"]["tablibrary"]["args"],
            json!(["mcp", "--data-dir", "/data", "--port", "9000"])
        );
    }
}
