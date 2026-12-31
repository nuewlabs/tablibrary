// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use super::*;
use crate::model::normalize_library;
use tempfile::TempDir;

fn page(id: &str, ws: &str, category: &str) -> Value {
    json!({ "libraryId": id, "workspaceId": ws, "title": format!("Title {id}"),
        "url": format!("https://{id}.example/page?token=private#part"),
        "category": category, "tags": ["old"], "groupId": -1 })
}

fn doc(workspaces: Value, shared: Value, tabs: Vec<Value>) -> LibraryDocument {
    normalize_library(
        json!({ "schemaVersion": 1, "workspaces": workspaces, "groups": [],
            "sharedCategories": shared, "tabs": tabs }),
        None,
    )
    .unwrap()
}

/// Two libraries sharing "Email"; A also has a local "Docs".
fn two_libraries(pages_each: usize) -> LibraryDocument {
    let mut tabs = vec![
        page("a-doc", "a", "Docs"),
        page("b-own", "b", "Canary Local"),
    ];
    for ws in ["a", "b"] {
        tabs.extend((0..pages_each).map(|n| page(&format!("{ws}{n:03}"), ws, "Inbox")));
    }
    doc(
        json!([
            { "id": "a", "name": "Client A", "archived": false },
            { "id": "b", "name": "Client B", "archived": false }
        ]),
        json!([{ "name": "Email", "otherNames": ["Mail"] }]),
        tabs,
    )
}

fn open(dir: &TempDir, doc: LibraryDocument) -> Library {
    Library::open_with_seed(&dir.path().join("t.db"), None, None, || Ok(Some(doc))).unwrap()
}

fn start(library: &mut Library, scope: Scope) -> Run {
    start_run(library, None, scope, "", false).unwrap()
}

/// Answers the next batch, choosing a category per library ID.
fn answer(library: &mut Library, run: &Run, choose: impl Fn(&str) -> Value) -> Checked {
    let (doc, run) = load_run(library, &run.id).unwrap();
    let batch = next_batch(&doc, &run).unwrap();
    let pages: Vec<Value> = batch["pages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let host = item["host"].as_str().unwrap().to_string();
            let mut out = choose(&host);
            out["id"] = item["id"].clone();
            out
        })
        .collect();
    let body = json!({ "pages": pages });
    submit(library, &doc, &run, body.as_object().unwrap()).unwrap()
}

fn review_of(library: &mut Library, run: &Run) -> (LibraryDocument, Review) {
    let (doc, run) = load_run(library, &run.id).unwrap();
    let review = build_review(&doc, Some(&run), None);
    (doc, review)
}

fn all_pages(review: &Review) -> HashSet<String> {
    review
        .filing
        .iter()
        .flat_map(|group| &group.pages)
        .chain(review.new_categories.iter().flat_map(|item| &item.pages))
        .map(|item| item.library_id.clone())
        .collect()
}

#[test]
fn batches_never_mix_libraries_or_name_another_librarys_categories() {
    let dir = TempDir::new().unwrap();
    let mut library = open(&dir, two_libraries(130));
    let run = start(&mut library, Scope::New);
    let mut batches = 0;
    let (doc, _) = load_runs(&mut library).unwrap();
    while let Some(batch) = {
        let run = library.run(&run.id).unwrap();
        next_batch(&doc, &run)
    } {
        batches += 1;
        assert!(batch["pages"].as_array().unwrap().len() <= 150);
        let text = batch.to_string();
        assert!(!text.contains("token=private") && !text.contains("#part"));
        if batch["library"] == "Client A" {
            assert!(!text.contains("Canary") && !text.contains("Client B"));
            assert_eq!(batch["localCategories"], json!(["Docs"]));
        } else {
            assert!(!text.contains("Docs") && !text.contains("Client A"));
        }
        answer(&mut library, &run, |_| json!({ "category": "Email" }));
        assert!(batches < 10);
    }
    assert!(batches >= 2);
    let run = library.run(&run.id).unwrap();
    assert!(progress(&doc, &run).ready);
}

#[test]
fn answers_are_checked_one_by_one() {
    let dir = TempDir::new().unwrap();
    let mut doc = two_libraries(4);
    doc.tabs[2].category = "Pinned".into();
    let mut library = open(&dir, doc);
    let run = start(&mut library, Scope::All);
    let (doc, run) = load_run(&mut library, &run.id).unwrap();
    let id_of = |library_id: &str| {
        let page = run.pages.iter().find(|p| p.library_id == library_id);
        page_ref(page.unwrap().position)
    };
    let pinned = doc.tabs[2].library_id.clone();
    let body = json!({
        "pages": [
            { "id": id_of("a-doc"), "category": "docs" },
            { "id": id_of("a001"), "category": "Mail", "tags": ["#Inbox", "inbox", ""] },
            { "id": id_of("a002"), "category": "Canary Local" },
            { "id": id_of("a003"), "category": 5 },
            { "id": id_of(&pinned), "remove": true },
            { "id": "p999", "category": "Email" }
        ],
        "sameNames": [
            { "name": "Docs", "same": "Email" },
            { "name": "Docs", "same": "Not shared" }
        ]
    });
    let checked = submit(&mut library, &doc, &run, body.as_object().unwrap()).unwrap();
    assert_eq!(checked.accepted, 3);
    let invalid: Vec<&str> = checked.invalid.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(invalid, [&id_of("a003"), &id_of(&pinned), "p999"]);
    // Another library's local name is only a proposal here.
    assert_eq!(checked.proposed, ["Canary Local"]);
    assert_eq!(checked.corrected.len(), 2);

    let saved = library.run(&run.id).unwrap();
    assert_eq!(saved.same_names.len(), 1);
    let answers: Vec<&Answer> = saved
        .pages
        .iter()
        .filter_map(|p| p.answer.as_ref())
        .collect();
    assert_eq!(answers.len(), 3);
    assert!(
        answers
            .iter()
            .any(|a| a.tags.as_deref() == Some(&["Inbox".to_string()])
                || a.tags.as_deref() == Some(&["inbox".to_string()]))
    );

    // The first answer stands.
    let again = json!({ "pages": [{ "id": id_of("a001"), "category": "Docs" }] });
    let checked = submit(&mut library, &doc, &saved, again.as_object().unwrap()).unwrap();
    assert_eq!((checked.accepted, checked.already_answered), (0, 1));
    assert_eq!(library.run(&run.id).unwrap().pages, saved.pages);
}

#[test]
fn a_25_library_run_survives_a_restart_and_creates_only_approved_names() {
    let dir = TempDir::new().unwrap();
    let workspaces: Vec<Value> = (0..25)
        .map(
            |n| json!({ "id": format!("l{n}"), "name": format!("Library {n}"), "archived": false }),
        )
        .collect();
    let tabs = (0..25)
        .flat_map(|ws| {
            (0..12).map(move |n| page(&format!("p{ws}x{n}"), &format!("l{ws}"), "Inbox"))
        })
        .collect();
    let mut library = open(
        &dir,
        doc(json!(workspaces), json!([{ "name": "Email" }]), tabs),
    );
    let run = start(&mut library, Scope::New);
    let choose = |host: &str| {
        // Half to a shared name, half to two spellings of a new one.
        match host.as_bytes()[host.find('x').unwrap() + 1] {
            b'0' | b'2' | b'4' => json!({ "category": "Email" }),
            b'1' => json!({ "category": "Travel Plans" }),
            _ => json!({ "category": "travel plan" }),
        }
    };
    for _ in 0..10 {
        answer(&mut library, &run, choose);
    }
    drop(library);
    let mut library = Library::open(&dir.path().join("t.db"), None, None).unwrap();
    for _ in 10..25 {
        answer(&mut library, &run, choose);
    }
    let (mut doc, review) = review_of(&mut library, &run);
    assert_eq!(review.libraries.len(), 25);
    assert_eq!(all_pages(&review).len(), 300, "every page has a proposal");
    assert_eq!(review.new_categories.len(), 1);
    assert!(review.new_categories[0].suggest_shared);

    // Without a decision on the new name, its pages stay put.
    let decisions = Decisions {
        pages: all_pages(&review),
        ..Decisions::default()
    };
    let applied = apply_review(&mut doc, &review, &decisions).unwrap();
    assert_eq!(applied.filed, review.filing[0].pages.len());
    let names: BTreeSet<&str> = doc.tabs.iter().map(|p| p.category.as_str()).collect();
    assert_eq!(names, BTreeSet::from(["Email", "Inbox"]));
}

#[test]
fn review_groups_answers_and_applies_only_what_was_chosen() {
    let dir = TempDir::new().unwrap();
    let mut library = open(&dir, two_libraries(8));
    let run = start(&mut library, Scope::New);
    let choose = |url: &str| match url.split('.').next().unwrap() {
        host if host.ends_with("0") || host.ends_with("1") => json!({ "category": "Mail" }),
        host if host.ends_with("2") => json!({ "category": "One Off" }),
        host if host.ends_with("3") => json!({ "category": null }),
        host if host.ends_with("4") => json!({ "remove": true, "reason": "Blank" }),
        _ => json!({ "category": "Launch", "tags": ["new"] }),
    };
    answer(&mut library, &run, choose);
    answer(&mut library, &run, choose);

    // Someone edits a page while the run is open.
    let state = library.read().unwrap();
    let mut edited = state.data.clone();
    let row = edited.tabs.iter_mut().find(|p| p.library_id == "a001");
    row.unwrap().tags = vec!["mine".into()];
    library.save(&edited, &state.version).unwrap();

    let (doc, review) = review_of(&mut library, &run);
    assert_eq!(review.changed_since[0].library_id, "a001");
    assert_eq!(review.filing.len(), 1);
    assert_eq!(review.filing[0].category, "Email");
    assert_eq!(review.filing[0].pages.len(), 3);
    assert_eq!(review.no_clear_fit.len(), 4, "too few pages, or no fit");
    assert_eq!(review.suggested_removals.len(), 2);
    assert_eq!(review.new_categories[0].pages.len(), 6);

    let decide = |choice, into: Option<&str>| Decisions {
        new_categories: vec![super::review::NewCategoryDecision {
            name: "Launch".into(),
            choice,
            into: into.map(str::to_string),
        }],
        pages: all_pages(&review)
            .into_iter()
            .chain(["a001".into()])
            .collect(),
        ..Decisions::default()
    };
    let apply = |decisions: &Decisions| {
        let mut next = doc.clone();
        let applied = apply_review(&mut next, &review, decisions).unwrap();
        next.validate().unwrap();
        (next, applied)
    };
    let (local, applied) = apply(&decide(NewCategoryChoice::Local, None));
    assert_eq!((applied.filed, applied.removed, applied.skipped), (9, 0, 1));
    assert_eq!(local.shared_categories.len(), 1);
    assert_eq!(local.tabs.len(), doc.tabs.len());
    assert_eq!(local.page("a005").unwrap().category, "Launch");
    assert_eq!(local.page("a005").unwrap().tags, ["new"]);
    assert_eq!(local.page("a001").unwrap().category, "Inbox");

    let (shared, _) = apply(&decide(NewCategoryChoice::Shared, None));
    assert!(shared.shared_categories.iter().any(|c| c.name == "Launch"));
    let (existing, _) = apply(&decide(NewCategoryChoice::Existing, Some("Email")));
    assert_eq!(existing.page("b006").unwrap().category, "Email");
    let bad = decide(NewCategoryChoice::Existing, Some("Docs"));
    assert!(apply_review(&mut doc.clone(), &review, &bad).is_err());
    let (removed, _) = apply(&Decisions {
        remove: ["a004".to_string()].into(),
        ..Decisions::default()
    });
    assert!(removed.page("a004").is_none() && removed.page("b004").is_some());
}

#[test]
fn mcp_and_paste_give_the_same_result() {
    let results: Vec<_> = [false, true]
        .into_iter()
        .map(|paste| {
            let dir = TempDir::new().unwrap();
            let mut library = open(&dir, two_libraries(5));
            let run = start(&mut library, Scope::New);
            let (doc, run) = load_run(&mut library, &run.id).unwrap();
            let batch = next_batch(&doc, &run).unwrap();
            let pages: Vec<Value> = batch["pages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| json!({ "id": p["id"], "category": "mail", "tags": ["x"] }))
                .collect();
            let body = json!({ "pages": pages });
            let body = if paste {
                parse_reply(&format!(
                    "Here you go:\n```json\n{body}\n```\nAnything else?"
                ))
                .unwrap()
            } else {
                body.as_object().unwrap().clone()
            };
            submit(&mut library, &doc, &run, &body).unwrap();
            let run = library.run(&run.id).unwrap();
            serde_json::to_value(build_review(&doc, Some(&run), None)).unwrap()
        })
        .collect();
    assert_eq!(results[0], results[1]);
    assert_eq!(
        results[0]["filing"][0]["pages"].as_array().unwrap().len(),
        5
    );
    assert!(parse_reply("no json").is_err());
    assert!(parse_reply("{ \"pages\": [ ").is_err());
}

#[test]
fn keeping_a_library_out_of_ai_takes_it_out_of_the_open_run() {
    let dir = TempDir::new().unwrap();
    let mut library = open(&dir, two_libraries(4));
    let run = start(&mut library, Scope::New);
    assert!(start_run(&mut library, None, Scope::New, "", false).is_err());

    let hide = |library: &mut Library, idx: usize| {
        let state = library.read().unwrap();
        let mut next = state.data.clone();
        next.workspaces[idx].keep_out_of_ai = true;
        library.save(&next, &state.version).unwrap();
    };
    hide(&mut library, 0);
    let (doc, run) = load_run(&mut library, &run.id).unwrap();
    let progress = progress(&doc, &run);
    assert_eq!(progress.libraries.len(), 1);
    assert_eq!(progress.libraries[0].id, "b");
    assert!(
        library
            .run(&run.id)
            .unwrap()
            .pages
            .iter()
            .all(|p| p.workspace_id == "b")
    );

    hide(&mut library, 1);
    assert!(load_runs(&mut library).unwrap().1.is_empty());
    assert!(start_run(&mut library, None, Scope::New, "", false).is_err());
    let ids = ["a".to_string()];
    assert!(start_run(&mut library, Some(&ids), Scope::New, "", false).is_err());
}
