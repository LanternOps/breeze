//! Tests for `requests_unread.rs` (W08 Task 35).

use super::*;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

const ID_A: &str = "0b9f3c1e-1111-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B: &str = "0b9f3c1e-2222-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C: &str = "0b9f3c1e-3333-4ccc-8ccc-cccccccccccc";
const REV_1: &str = "9e107d9d372bb6826bd81d3542a419d6";
const REV_2: &str = "e4d909c290d0fb1ca068ffaddf22cbd0";

fn scratch(tag: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!(
        "breeze-assist-unread-{tag}-{}-{nanos}",
        std::process::id()
    ))
}

fn unread(entries: &[(&str, u64)]) -> Vec<(String, u64)> {
    entries
        .iter()
        .map(|(id, seq)| (id.to_string(), *seq))
        .collect()
}

fn summary(count: u64, open: u64, revision: Option<&str>, entries: &[(&str, u64)]) -> Unread {
    Unread {
        count,
        open,
        revision: revision.map(str::to_string),
        unread: unread(entries),
        started: BTreeSet::new(),
    }
}

// ---- revision and payload shapes -----------------------------------------

#[test]
fn revision_shape_is_lowercase_hex_up_to_64() {
    assert!(valid_revision("0"));
    assert!(valid_revision(REV_1));
    assert!(valid_revision(&"f".repeat(64)));
    for bad in [
        "",
        "ABC",
        "12g4",
        " 12",
        "12 ",
        "../etc",
        &"a".repeat(65),
        "１２",
        "0x12",
    ] {
        assert!(!valid_revision(bad), "{bad:?}");
    }
}

#[test]
fn hint_payload_is_taken_only_with_a_valid_revision() {
    assert_eq!(
        hint_from_payload(&format!(r#"{{"revision":"{REV_1}"}}"#)),
        Some(REV_1.to_string())
    );
    for bad in [
        r#"{"revision":"ABC"}"#,
        r#"{"revision":7}"#,
        r#"{}"#,
        "not json",
        r#"{"revision":""}"#,
    ] {
        assert_eq!(hint_from_payload(bad), None, "{bad}");
    }
}

#[test]
fn activity_seq_is_parsed_as_u64_at_and_above_2_pow_53() {
    let body = r#"{"count":4,"open":2,"revision":"abc","unread":[
        {"id":"0b9f3c1e-1111-4aaa-8aaa-aaaaaaaaaaaa","activitySeq":"9007199254740992"},
        {"id":"0b9f3c1e-2222-4bbb-8bbb-bbbbbbbbbbbb","activitySeq":"9007199254740993"},
        {"id":"0b9f3c1e-3333-4ccc-8ccc-cccccccccccc","activitySeq":"18446744073709551615"},
        {"id":"0b9f3c1e-4444-4ddd-8ddd-dddddddddddd","activitySeq":"18446744073709551616"},
        {"id":"0b9f3c1e-5555-4eee-8eee-eeeeeeeeeeee","activitySeq":"-1"},
        {"id":"0b9f3c1e-6666-4fff-8fff-ffffffffffff","activitySeq":"1e3"},
        {"id":"0b9f3c1e-7777-4aaa-8aaa-aaaaaaaaaaaa","activitySeq":12},
        {"id":"../../etc/passwd","activitySeq":"5"},
        {"activitySeq":"5"}
    ]}"#;
    let u = parse_unread(body).expect("the summary parses");
    assert_eq!((u.count, u.open), (4, 2));
    assert_eq!(u.revision.as_deref(), Some("abc"));
    assert_eq!(
        u.unread,
        unread(&[
            (ID_A, 9_007_199_254_740_992),
            (ID_B, 9_007_199_254_740_993),
            (ID_C, u64::MAX)
        ]),
        "values that do not parse as u64, and ids that are not request ids, are skipped"
    );
    // Above 2^53 the two neighbours stay distinct (an f64 would merge them).
    assert_ne!(u.unread[0].1, u.unread[1].1);
}

#[test]
fn a_malformed_revision_is_dropped_and_a_malformed_summary_is_refused() {
    let u = parse_unread(r#"{"count":0,"open":0,"revision":"NOT-HEX","unread":[]}"#).unwrap();
    assert_eq!(u.revision, None);
    assert_eq!(
        parse_unread(r#"{"count":0,"open":0,"unread":[]}"#)
            .unwrap()
            .revision,
        None
    );
    for bad in [
        "",
        "[]",
        r#"{"count":-1,"open":0,"unread":[]}"#,
        r#"{"open":0,"unread":[]}"#,
        r#"{"count":1,"open":0}"#,
    ] {
        assert_eq!(parse_unread(bad), None, "{bad}");
    }
}

#[test]
fn status_rules_classify_every_answer() {
    assert!(matches!(
        classify(200, r#"{"count":1,"open":1,"unread":[]}"#),
        Outcome::Fetched(_)
    ));
    assert!(matches!(classify(200, "garbage"), Outcome::Failed));
    assert!(matches!(
        classify(401, r#"{"code":"principal_required"}"#),
        Outcome::Unauthorized
    ));
    assert!(matches!(classify(401, ""), Outcome::Unauthorized));
    assert!(matches!(classify(429, ""), Outcome::RateLimited));
    assert!(matches!(
        classify(403, r#"{"code":"requests_unavailable"}"#),
        Outcome::Unavailable
    ));
    assert!(matches!(
        classify(403, r#"{"code":"something_else"}"#),
        Outcome::Failed
    ));
    for status in [500, 502, 503, 404, 302] {
        assert!(matches!(classify(status, ""), Outcome::Failed), "{status}");
    }
}

#[test]
fn the_unread_route_is_a_personal_route() {
    use crate::ipc::token::{credential_for_path, CredentialKind};
    assert_eq!(credential_for_path(UNREAD_PATH), CredentialKind::Principal);
}

// ---- the trigger state machine ---------------------------------------------

fn fetched(revision: Option<&str>) -> Outcome {
    Outcome::Fetched(summary(1, 1, revision, &[(ID_A, 5)]))
}

#[test]
fn triggers_during_a_fetch_coalesce_into_one_follow_up() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(
        s.trigger(Trigger::Credential, t0, true),
        "the first trigger starts a fetch"
    );
    for _ in 0..10 {
        assert!(
            !s.trigger(Trigger::AfterRead, t0, true),
            "one fetch in flight at a time"
        );
        assert!(!s.trigger(Trigger::Hint(REV_2.into()), t0, true));
    }
    assert!(
        s.finish(&fetched(Some(REV_1)), t0, true),
        "exactly one follow-up"
    );
    assert!(!s.finish(&fetched(Some(REV_1)), t0, true), "and no more");
    assert!(
        s.trigger(Trigger::AfterRead, t0 + AFTER_READ_FLOOR, true),
        "idle again: the next trigger starts"
    );
}

#[test]
fn a_hint_for_the_revision_just_fetched_starts_nothing() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::Hint(REV_1.into()), t0, true));
    assert!(!s.trigger(Trigger::Hint(REV_1.into()), t0, true));
    assert!(
        !s.finish(&fetched(Some(REV_1)), t0, true),
        "the queued hint was answered by the fetch"
    );
    assert!(
        !s.trigger(Trigger::Hint(REV_1.into()), t0, true),
        "a repeated hint is not a change"
    );
    assert!(
        s.trigger(Trigger::Hint(REV_2.into()), t0, true),
        "a different revision is"
    );
    assert!(!s.trigger(Trigger::Hint("NOT HEX".into()), t0, true));
}

#[test]
fn a_hint_with_a_malformed_revision_is_ignored() {
    let mut s = Scheduler::default();
    assert!(!s.trigger(Trigger::Hint("ABC".into()), Instant::now(), true));
    assert!(!s.trigger(Trigger::Hint("".into()), Instant::now(), true));
}

#[test]
fn no_fetch_without_a_credential() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    for t in [
        Trigger::Hint(REV_1.into()),
        Trigger::WindowShown,
        Trigger::AfterRead,
        Trigger::Credential,
    ] {
        assert!(!s.trigger(t, t0, false));
    }
    assert!(
        s.trigger(Trigger::Credential, t0, true),
        "the credential's arrival fetches"
    );
}

#[test]
fn unauthorized_waits_for_the_next_credential_then_fetches_once() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::Hint(REV_1.into()), t0, true));
    assert!(!s.finish(&Outcome::Unauthorized, t0, true));
    for t in [
        Trigger::Hint(REV_2.into()),
        Trigger::WindowShown,
        Trigger::AfterRead,
    ] {
        assert!(!s.trigger(t, t0, true), "nothing until the next credential");
    }
    assert!(
        s.trigger(Trigger::Credential, t0, true),
        "the next credential fetches"
    );
    assert!(!s.trigger(Trigger::Credential, t0, true));
    assert!(
        s.finish(&fetched(Some(REV_2)), t0, true),
        "a credential during the fetch fetches again"
    );
    assert!(!s.finish(&fetched(Some(REV_2)), t0, true));
}

#[test]
fn a_credential_arriving_during_an_unauthorized_fetch_is_used() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::AfterRead, t0, true));
    assert!(!s.trigger(Trigger::Credential, t0, true));
    assert!(
        s.finish(&Outcome::Unauthorized, t0, true),
        "the new credential gets its one fetch"
    );
}

#[test]
fn rate_limited_and_unavailable_do_not_retry_until_the_next_trigger() {
    let t0 = Instant::now();
    for outcome in [Outcome::RateLimited, Outcome::Unavailable] {
        let mut s = Scheduler::default();
        assert!(s.trigger(Trigger::AfterRead, t0, true));
        assert!(!s.trigger(Trigger::Hint(REV_1.into()), t0, true));
        assert!(!s.finish(&outcome, t0, true), "{outcome:?}: no retry");
        assert!(
            s.trigger(Trigger::Hint(REV_2.into()), t0, true),
            "{outcome:?}: the next trigger fetches"
        );
    }
}

#[test]
fn a_failed_fetch_is_retried_by_the_next_trigger() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::Hint(REV_1.into()), t0, true));
    assert!(!s.finish(&Outcome::Failed, t0, true));
    assert!(
        s.trigger(Trigger::Hint(REV_1.into()), t0, true),
        "the same hint again retries after a failure"
    );
    // A trigger that arrived during the failed fetch runs as its follow-up.
    assert!(!s.trigger(Trigger::AfterRead, t0, true));
    assert!(s.finish(&Outcome::Failed, t0, true));
}

#[test]
fn window_show_fetches_at_most_once_per_five_seconds() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::WindowShown, t0, true));
    assert!(!s.finish(&fetched(None), t0, true));
    assert!(!s.trigger(Trigger::WindowShown, t0 + Duration::from_secs(1), true));
    assert!(!s.trigger(
        Trigger::WindowShown,
        t0 + Duration::from_millis(4_999),
        true
    ));
    assert!(s.trigger(Trigger::WindowShown, t0 + Duration::from_secs(5), true));
    assert!(!s.finish(&fetched(None), t0, true));
    // Other triggers are not debounced.
    assert!(s.trigger(Trigger::AfterRead, t0 + Duration::from_secs(6), true));
}

// ---- which requests need a notice ------------------------------------------

#[test]
fn first_run_initialises_the_marks_without_a_notice() {
    let p = plan_notices(None, &unread(&[(ID_A, 5), (ID_B, 9)]));
    assert_eq!(p.passed.len(), 0);
    assert_eq!(
        p.marks,
        BTreeMap::from([(ID_A.to_string(), 5), (ID_B.to_string(), 9)])
    );
}

#[test]
fn reply_notice_fires_once_per_request_sequence() {
    let marks = plan_notices(None, &unread(&[(ID_A, 5)])).marks;
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 7)]));
    assert_eq!(p.passed.len(), 1);
    let again = plan_notices(Some(&p.marks), &unread(&[(ID_A, 7)]));
    assert_eq!(
        again.passed.len(),
        0,
        "the same request and sequence is not notified twice"
    );
}

#[test]
fn a_later_commit_with_a_lower_sequence_on_a_different_request_still_raises_a_notice() {
    let marks = BTreeMap::from([(ID_A.to_string(), 11u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 11), (ID_B, 10)]));
    assert_eq!(
        p.passed.len(),
        1,
        "B's 10 is new for B even though A is at 11"
    );
}

#[test]
fn several_requests_in_one_fetch_count_once_each() {
    let marks = BTreeMap::from([(ID_A.to_string(), 1u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 4), (ID_B, 5), (ID_C, 6)]));
    assert_eq!(p.passed.len(), 3);
}

#[test]
fn marks_never_go_backwards() {
    let marks = BTreeMap::from([(ID_A.to_string(), 9u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 3)]));
    assert_eq!(p.passed.len(), 0);
    assert_eq!(p.marks[ID_A], 9);
}

#[test]
fn marks_are_bounded_at_500_dropping_requests_no_longer_unread_first() {
    let mut marks = BTreeMap::new();
    for i in 0..600u64 {
        marks.insert(format!("0b9f3c1e-0000-4000-8000-{i:012}"), i + 1);
    }
    // Two requests still unread, one of them the oldest mark.
    let still = [
        ("0b9f3c1e-0000-4000-8000-000000000000", 1u64),
        ("0b9f3c1e-0000-4000-8000-000000000001", 2),
    ];
    let p = plan_notices(Some(&marks), &unread(&still));
    assert_eq!(p.marks.len(), MAX_MARKS);
    for (id, _) in still {
        assert!(p.marks.contains_key(id), "an unread request keeps its mark");
    }
    // The lowest marks of requests no longer unread go first.
    assert!(!p.marks.contains_key("0b9f3c1e-0000-4000-8000-000000000002"));
    assert!(p.marks.contains_key("0b9f3c1e-0000-4000-8000-000000000599"));
}

// ---- the marks file --------------------------------------------------------

#[test]
fn marks_file_round_trips_u64_sequences_as_decimal_strings() {
    let dir = scratch("roundtrip");
    let scope = marks_scope("agent-1", "account-1");
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, u64::MAX)])).len(),
        0,
        "first run"
    );
    let text = std::fs::read_to_string(dir.join(MARKS_FILE)).unwrap();
    assert!(
        text.contains("\"18446744073709551615\""),
        "stored as a decimal string: {text}"
    );
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, u64::MAX)])).len(),
        0
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_marks_file_is_replaced_atomically_and_leaves_no_temp_files() {
    let dir = scratch("atomic");
    let scope = marks_scope("agent-1", "account-1");
    update_marks_file(&dir, &scope, &unread(&[(ID_A, 1)]));
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, 2)])).len(),
        1
    );
    let names: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(
        names
            .iter()
            .all(|n| n == MARKS_FILE || n == MARKS_LOCK_FILE),
        "{names:?}"
    );
    let src = include_str!("requests_unread.rs");
    let write = &src[src.find("fn write_marks_atomically(").expect("the writer")..];
    let write = &write[..write.find("\n}\n").unwrap()];
    for step in ["create_new(true)", ".sync_all()", "std::fs::rename("] {
        assert!(write.contains(step), "the writer uses {step}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn owner_or_install_change_starts_clean() {
    let dir = scratch("scope");
    let a = marks_scope("agent-1", "account-1");
    assert_eq!(update_marks_file(&dir, &a, &unread(&[(ID_A, 5)])).len(), 0);
    assert_eq!(update_marks_file(&dir, &a, &unread(&[(ID_A, 6)])).len(), 1);
    for other in [
        marks_scope("agent-2", "account-1"),
        marks_scope("agent-1", "account-2"),
    ] {
        assert_ne!(other, a);
        assert_eq!(
            update_marks_file(&dir, &other, &unread(&[(ID_A, 9), (ID_B, 3)])).len(),
            0,
            "a new scope initialises silently"
        );
    }
    assert!(
        !std::fs::read_to_string(dir.join(MARKS_FILE))
            .unwrap()
            .contains("agent-1"),
        "the scope is a digest"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_corrupt_or_unreadable_marks_file_is_treated_as_empty_and_replaced() {
    let scope = marks_scope("agent-1", "account-1");
    for (tag, bytes) in [
        ("garbage", b"\x00\xffnot json".to_vec()),
        ("truncated", br#"{"v":1,"scope":""#.to_vec()),
        (
            "wrong-shape",
            br#"{"v":1,"scope":"x","marks":[1,2]}"#.to_vec(),
        ),
        (
            "bad-seq",
            format!(r#"{{"v":1,"scope":"{scope}","marks":{{"{ID_A}":"-4"}}}}"#).into_bytes(),
        ),
        (
            "future-version",
            format!(r#"{{"v":99,"scope":"{scope}","marks":{{}}}}"#).into_bytes(),
        ),
    ] {
        let dir = scratch(tag);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(MARKS_FILE), &bytes).unwrap();
        assert_eq!(
            update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)])).len(),
            0,
            "{tag}: initialised, no notice"
        );
        assert_eq!(
            update_marks_file(&dir, &scope, &unread(&[(ID_A, 6)])).len(),
            1,
            "{tag}: replaced with a working file"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
    // A directory where the file should be: no panic, no notice.
    let dir = scratch("dir-in-the-way");
    std::fs::create_dir_all(dir.join(MARKS_FILE)).unwrap();
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)])).len(),
        0
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn two_writers_merge_by_maximum() {
    let dir = scratch("merge");
    let scope = marks_scope("agent-1", "account-1");
    update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)]));
    // Another process advanced A to 8 and added B.
    let mut other = read_marks(&dir, &scope).unwrap();
    other.insert(ID_A.to_string(), 8);
    other.insert(ID_B.to_string(), 4);
    write_marks_atomically(&dir, &scope, &other).unwrap();
    // This process saw A at 6 (stale) and C new.
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, 6), (ID_C, 2)])).len(),
        1,
        "only C is new"
    );
    let merged = read_marks(&dir, &scope).unwrap();
    assert_eq!(merged[ID_A], 8, "the higher mark wins");
    assert_eq!(merged[ID_B], 4, "the other writer's entry is kept");
    assert_eq!(merged[ID_C], 2);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn two_processes_raise_one_notice_between_them() {
    let dir = scratch("race");
    let scope = marks_scope("agent-1", "account-1");
    update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)]));
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let (dir, scope) = (dir.clone(), scope.clone());
            std::thread::spawn(move || update_marks_file(&dir, &scope, &unread(&[(ID_A, 6)])))
        })
        .collect();
    let total: usize = handles.into_iter().map(|h| h.join().unwrap().len()).sum();
    assert_eq!(total, 1, "the lock serialises read-decide-write");
    assert!(read_marks(&dir, &scope).is_some(), "the file is intact");
    let _ = std::fs::remove_dir_all(dir);
}

// ---- one fetch's effect ----------------------------------------------------

#[test]
fn a_fetch_updates_the_badge_and_tray_and_raises_one_notice() {
    let dir = scratch("effects");
    let scope = marks_scope("agent-1", "account-1");
    let mut shown = Shown::default();
    let first = apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(2, 3, Some(REV_1), &[(ID_A, 5), (ID_B, 6)])),
        &dir,
        &scope,
        false,
    );
    assert_eq!(
        first,
        Effects {
            publish: true,
            notice: None
        }
    );
    assert_eq!(
        shown,
        Shown {
            count: 2,
            open: 3,
            available: true,
            open_target: None,
        }
    );
    let second = apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(
            3,
            3,
            Some(REV_2),
            &[(ID_A, 7), (ID_B, 8), (ID_C, 1)],
        )),
        &dir,
        &scope,
        false,
    );
    assert_eq!(
        second,
        Effects {
            publish: true,
            notice: Some(Notice::RequestReply)
        },
        "three new replies, one notice"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn no_notice_while_the_window_is_showing_but_the_marks_advance() {
    let dir = scratch("focused");
    let scope = marks_scope("agent-1", "account-1");
    let mut shown = Shown::default();
    apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(1, 1, None, &[(ID_A, 5)])),
        &dir,
        &scope,
        false,
    );
    let seen = apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(1, 1, None, &[(ID_A, 6)])),
        &dir,
        &scope,
        true,
    );
    assert!(seen.notice.is_none(), "the person is looking at Assist");
    let later = apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(1, 1, None, &[(ID_A, 6)])),
        &dir,
        &scope,
        false,
    );
    assert!(
        later.notice.is_none(),
        "the mark advanced while the window was showing"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn status_outcomes_keep_or_clear_the_badge() {
    let dir = scratch("status");
    let scope = marks_scope("agent-1", "account-1");
    let start = Shown {
        count: 2,
        open: 1,
        available: true,
        open_target: Some(ID_A.to_owned()),
    };
    for outcome in [
        Outcome::Unauthorized,
        Outcome::RateLimited,
        Outcome::Failed,
        Outcome::Skipped,
    ] {
        let mut shown = start.clone();
        let e = apply_outcome(&mut shown, &outcome, &dir, &scope, false);
        assert_eq!(shown, start, "{outcome:?} keeps the last badge");
        assert_eq!(
            e,
            Effects {
                publish: false,
                notice: None
            }
        );
    }
    let mut shown = start.clone();
    let e = apply_outcome(&mut shown, &Outcome::Unavailable, &dir, &scope, false);
    assert_eq!(
        shown,
        Shown {
            count: 0,
            open: 0,
            available: false,
            open_target: None,
        },
        "403 clears the badge and hides My requests"
    );
    assert_eq!(
        e,
        Effects {
            publish: true,
            notice: None
        }
    );
    assert_eq!(shown.tray_open_requests(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn my_requests_item_is_hidden_when_no_request_is_open() {
    use crate::tray_menu::{tray_menu_entries, TrayExtras};
    let cfg: crate::HelperConfig = serde_norway::from_str("{}").unwrap();
    let entries = |shown: &Shown| {
        let extras = TrayExtras {
            open_requests: shown.tray_open_requests(),
            ..Default::default()
        };
        tray_menu_entries(&cfg, &extras)
    };
    let label = |shown: &Shown| {
        entries(shown)
            .into_iter()
            .find(|(id, _)| *id == "my_requests")
            .map(|(_, l)| l)
    };
    assert_eq!(
        label(&Shown {
            count: 1,
            open: 2,
            available: true,
            open_target: None,
        })
        .as_deref(),
        Some("My requests (2)")
    );
    assert_eq!(
        label(&Shown {
            count: 1,
            open: 0,
            available: true,
            open_target: None,
        }),
        None,
        "nothing open"
    );
    assert_eq!(
        label(&Shown {
            count: 0,
            open: 2,
            available: false,
            open_target: None,
        }),
        None,
        "requests unavailable"
    );
    assert!(Shown {
        count: 1,
        open: 0,
        available: true,
        open_target: None,
    }
    .badged());
    assert!(!Shown {
        count: 0,
        open: 3,
        available: true,
        open_target: None,
    }
    .badged());
    // The tray reads the count from here.
    let lib = include_str!("lib.rs")
        .split("\nmod tests {")
        .next()
        .unwrap();
    let extras = &lib[lib.find("fn tray_extras(").unwrap()..];
    let extras = &extras[..extras.find("\n}\n").unwrap()];
    assert!(
        extras.contains("crate::requests_unread::tray_open_requests()"),
        "{extras}"
    );
}

// ---- the fetch itself -----------------------------------------------------

/// A one-shot HTTP server that records each request's line and Authorization.
async fn fake_server(
    status: u16,
    body: &'static str,
) -> (
    String,
    std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                match sock.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
            let head = String::from_utf8_lossy(&buf).to_string();
            let line = head.lines().next().unwrap_or("").to_string();
            let auth = head
                .lines()
                .find_map(|l| {
                    l.strip_prefix("authorization: ")
                        .or_else(|| l.strip_prefix("Authorization: "))
                })
                .unwrap_or("")
                .to_string();
            log.lock().unwrap().push((line, auth));
            let reply = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(reply.as_bytes()).await;
        }
    });
    (format!("http://{addr}"), seen)
}

#[tokio::test]
async fn unread_fetch_uses_the_principal_credential_and_skips_without_one() {
    use crate::ipc::token::PrincipalToken;
    let (api, seen) = fake_server(200, r#"{"count":1,"open":1,"unread":[]}"#).await;
    let client = reqwest::Client::new();

    // Never delivered, delivered then cleared, refused, expired: nothing is sent.
    let never = PrincipalToken::new();
    let cleared = PrincipalToken::new();
    cleared.set("brz_p_x".into(), "2999-01-01T00:00:00Z", "Dana".into());
    cleared.clear();
    let required = PrincipalToken::new();
    required.note_principal_required();
    let expired = PrincipalToken::new();
    expired.set("brz_p_x".into(), "2001-01-01T00:00:00Z", "Dana".into());
    for principal in [&never, &cleared, &required, &expired] {
        assert!(matches!(
            fetch_unread(&client, &api, principal).await,
            Outcome::Skipped
        ));
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        seen.lock().unwrap().is_empty(),
        "no request without the per-person credential"
    );

    let live = PrincipalToken::new();
    live.set("brz_p_live".into(), "2999-01-01T00:00:00Z", "Dana".into());
    assert!(matches!(
        fetch_unread(&client, &format!("{api}/"), &live).await,
        Outcome::Fetched(_)
    ));
    let got = seen.lock().unwrap().clone();
    assert_eq!(
        got,
        vec![(
            "GET /api/v1/helper/requests/unread HTTP/1.1".to_string(),
            "Bearer brz_p_live".to_string()
        )]
    );
}

#[tokio::test]
async fn unread_fetch_maps_statuses() {
    use crate::ipc::token::PrincipalToken;
    let live = PrincipalToken::new();
    live.set("brz_p_live".into(), "2999-01-01T00:00:00Z", "Dana".into());
    let client = reqwest::Client::new();
    for (status, body, want) in [
        (401u16, r#"{"code":"principal_required"}"#, "Unauthorized"),
        (429, "{}", "RateLimited"),
        (403, r#"{"code":"requests_unavailable"}"#, "Unavailable"),
        (503, "", "Failed"),
    ] {
        let (api, _) = fake_server(status, body).await;
        let got = format!("{:?}", fetch_unread(&client, &api, &live).await);
        assert_eq!(got, want, "{status}");
    }
    // Nothing listening: a network failure.
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    assert!(matches!(
        fetch_unread(&client, &format!("http://{closed}"), &live).await,
        Outcome::Failed
    ));
}

// ---- logging ---------------------------------------------------------------

#[test]
fn no_id_revision_or_text_is_logged_on_any_path() {
    let dir = scratch("logs");
    let scope = marks_scope("agent-secret-id", "S-1-5-21-account");
    let secrets = [
        ID_A,
        ID_B,
        REV_1,
        REV_2,
        "agent-secret-id",
        "S-1-5-21-account",
        "brz_p_",
        &scope,
    ];
    take_logged();
    let mut s = Scheduler::default();
    let t0 = Instant::now();
    s.trigger(Trigger::Hint(REV_1.into()), t0, true);
    s.trigger(Trigger::Hint("NOT-HEX".into()), t0, true);
    let _ = hint_from_payload(r#"{"revision":"NOT-HEX-9e107d9d"}"#);
    let mut shown = Shown::default();
    for outcome in [
        Outcome::Fetched(summary(2, 2, Some(REV_1), &[(ID_A, 5), (ID_B, 6)])),
        Outcome::Fetched(summary(2, 2, Some(REV_2), &[(ID_A, 7), (ID_B, 8)])),
        Outcome::Unauthorized,
        Outcome::RateLimited,
        Outcome::Unavailable,
        Outcome::Failed,
        Outcome::Skipped,
    ] {
        s.finish(&outcome, t0, true);
        apply_outcome(&mut shown, &outcome, &dir, &scope, false);
    }
    std::fs::write(dir.join(MARKS_FILE), b"corrupt").unwrap();
    apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(1, 1, Some(REV_1), &[(ID_A, 9)])),
        &dir,
        &scope,
        false,
    );
    let _ = parse_unread(&format!(
        r#"{{"count":1,"open":1,"revision":"{REV_1}","unread":[{{"id":"{ID_A}","activitySeq":"x"}}]}}"#
    ));
    let logged = take_logged();
    assert!(
        !logged.is_empty(),
        "the paths above log their outcome class"
    );
    for line in &logged {
        for secret in secrets {
            assert!(!line.contains(secret), "{line:?} contains {secret:?}");
        }
    }
    // Every log line in the module goes through `log` (one eprintln), and
    // no format argument names an id, revision, token, subject or body.
    let src = include_str!("requests_unread.rs");
    assert_eq!(src.matches("eprintln!").count(), 1, "only `log` prints");
    for call in src.split("log(&format!(").skip(1) {
        let call = &call[..call.find("));").unwrap_or(call.len())];
        for name in [
            "id", "revision", "rev", "token", "scope", "subject", "body", "key", "owner",
        ] {
            assert!(
                !call.contains(&format!("{{{name}")) && !call.contains(&format!(", {name}")),
                "log names {name}: {call}"
            );
        }
    }
    let _ = std::fs::remove_dir_all(dir);
}

// ---- wiring ------------------------------------------------------------------

#[test]
fn the_ipc_arm_and_the_credential_frame_trigger_a_fetch() {
    let client = include_str!("ipc/client.rs")
        .split("\nmod tests {")
        .next()
        .unwrap();
    let arm = &client[client
        .find("\"assist_requests_changed\" =>")
        .expect("the IPC arm")..];
    let arm = &arm[..arm.find("\n            \"").unwrap()];
    assert!(
        arm.contains("crate::requests_unread::hint_from_payload("),
        "{arm}"
    );
    assert!(
        arm.contains("crate::requests_unread::trigger(crate::requests_unread::Trigger::Hint("),
        "{arm}"
    );
    let cred = &client[client.find("\"helper_principal_token\" =>").unwrap()..];
    let cred = &cred[..cred.find("\n            \"").unwrap()];
    assert!(
        cred.contains(
            "crate::requests_unread::trigger(crate::requests_unread::Trigger::Credential)"
        ),
        "{cred}"
    );
}

#[test]
fn the_notice_call_passes_only_the_partner_name() {
    let src = include_str!("requests_unread.rs")
        .split("\n#[cfg(test)]\n#[path")
        .next()
        .unwrap();
    let calls: Vec<&str> = src
        .match_indices("show_notice(")
        .map(|(i, _)| &src[i..i + src[i..].find(';').unwrap()])
        .collect();
    assert_eq!(calls, vec!["show_notice(&app, notice, partner.as_deref())"]);
    assert!(src.contains("let partner = (notice == Notice::RequestReply)"));
    assert!(src.contains(".then(|| crate::notify::partner_name(&app))"));
}

#[test]
fn the_window_and_frontend_triggers_are_wired() {
    let lib = include_str!("lib.rs")
        .split("\nmod tests {")
        .next()
        .unwrap();
    assert!(lib
        .contains("crate::requests_unread::trigger(crate::requests_unread::Trigger::WindowShown)"));
    let cmd = &lib[lib
        .find("fn requests_unread_refresh(")
        .expect("the refresh command")..];
    let cmd = &cmd[..cmd.find("\n}\n").unwrap()];
    let guard = cmd
        .find("deny_message_window(")
        .expect("the command refuses card windows");
    let fire = cmd
        .find("crate::requests_unread::trigger(crate::requests_unread::Trigger::AfterRead)")
        .unwrap();
    assert!(guard < fire);
    assert!(
        lib.contains("crate::requests_unread::start("),
        "setup starts the driver"
    );
    // A tray click on My requests opens Requests.
    let menu = &lib[lib.find("\"my_requests\" =>").expect("its own arm")..];
    let menu = &menu[..menu.find("show_window(").unwrap()];
    assert!(menu.contains("SHOW_REQUESTS_EVENT"), "{menu}");
}

// ---- hardening (W08 follow-up) --------------------------------------------

/// A server that answers every request with `raw` (a whole HTTP response),
/// recording each request line, and how many bytes of the answer it wrote.
async fn raw_server(raw: Vec<u8>) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                match sock.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
            log.lock().unwrap().push(
                String::from_utf8_lossy(&buf)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string(),
            );
            let _ = sock.write_all(&raw).await;
        }
    });
    (format!("http://{addr}"), seen)
}

fn live_principal() -> crate::ipc::token::PrincipalToken {
    let p = crate::ipc::token::PrincipalToken::new();
    p.set("brz_p_live".into(), "2999-01-01T00:00:00Z", "Dana".into());
    p
}

#[tokio::test]
async fn an_answer_larger_than_the_cap_is_refused() {
    let client = reqwest::Client::new();
    // Announced too large: refused from the header, before any read.
    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", MAX_BODY_BYTES + 1);
    let (api, _) = raw_server(head.into_bytes()).await;
    let (outcome, transport) = fetch_unread_reporting(&client, &api, &live_principal()).await;
    assert_eq!((outcome, transport), (Outcome::Failed, false));
    // Not announced (chunked): reading stops once the total passes the cap.
    let mut raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
    let piece = vec![b' '; 64 * 1024];
    for _ in 0..(MAX_BODY_BYTES / piece.len() + 2) {
        raw.extend_from_slice(format!("{:x}\r\n", piece.len()).as_bytes());
        raw.extend_from_slice(&piece);
        raw.extend_from_slice(b"\r\n");
    }
    raw.extend_from_slice(b"0\r\n\r\n");
    let (api, _) = raw_server(raw).await;
    let (outcome, transport) = fetch_unread_reporting(&client, &api, &live_principal()).await;
    assert_eq!((outcome, transport), (Outcome::Failed, false));
    // The reader stops at the cap rather than buffering the whole answer.
    let src = include_str!("requests_unread.rs");
    let body = &src[src.find("async fn read_capped(").expect("a capped reader")..];
    let body = &body[..body.find("\n}\n").unwrap()];
    assert!(
        body.contains("content_length()")
            && body.contains(".chunk()")
            && !body.contains(".bytes()"),
        "{body}"
    );
}

#[tokio::test]
async fn an_answer_at_the_cap_is_read() {
    let mut json = String::from(r#"{"count":0,"open":0,"unread":[]}"#);
    json.push_str(&" ".repeat(MAX_BODY_BYTES - json.len()));
    let raw = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len());
    let (api, _) = raw_server(raw.into_bytes()).await;
    let (outcome, _) =
        fetch_unread_reporting(&reqwest::Client::new(), &api, &live_principal()).await;
    assert!(matches!(outcome, Outcome::Fetched(_)), "{outcome:?}");
}

#[tokio::test]
async fn a_redirect_is_not_followed_and_fails() {
    let (api, seen) = raw_server(Vec::new()).await;
    let raw = format!("HTTP/1.1 302 Found\r\nLocation: {api}/elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let (api, seen_302) = raw_server(raw.into_bytes()).await;
    drop(seen);
    let cfg = crate::AgentConfigFull {
        api_url: api.clone(),
        file_token: None,
        agent_id: "agent".to_string(),
        mtls_cert_pem: None,
        mtls_key_pem: None,
    };
    let client = crate::build_no_redirect_client(&cfg).expect("the unread client builds");
    let (outcome, transport) = fetch_unread_reporting(&client, &api, &live_principal()).await;
    assert_eq!((outcome, transport), (Outcome::Failed, false));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(seen_302.lock().unwrap().len(), 1, "no second request");
    // Production fetches with that client.
    let src = include_str!("requests_unread.rs");
    let once = &src[src.find("async fn fetch_once(").unwrap()..];
    let once = &once[..once.find("\n}\n").unwrap()];
    assert!(once.contains("state.no_redirect_client.clone()"), "{once}");
    let lib = include_str!("lib.rs")
        .split("\nmod tests {")
        .next()
        .unwrap();
    let build = &lib[lib.find("fn build_no_redirect_client(").unwrap()..];
    let build = &build[..build.find("\n}\n").unwrap()];
    assert!(build.contains("redirect::Policy::none)"), "{build}");
}

#[tokio::test]
async fn only_a_transport_error_rebuilds_the_http_state() {
    let client = reqwest::Client::new();
    for (status, body) in [(500u16, ""), (404, ""), (200, "not json")] {
        let raw = format!(
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let (api, _) = raw_server(raw.into_bytes()).await;
        let (outcome, transport) = fetch_unread_reporting(&client, &api, &live_principal()).await;
        assert_eq!((outcome, transport), (Outcome::Failed, false), "{status}");
    }
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    let (outcome, transport) =
        fetch_unread_reporting(&client, &format!("http://{closed}"), &live_principal()).await;
    assert_eq!((outcome, transport), (Outcome::Failed, true));
    let src = include_str!("requests_unread.rs");
    let once = &src[src.find("async fn fetch_once(").unwrap()..];
    let once = &once[..once.find("\n}\n").unwrap()];
    assert!(
        once.contains("if transport {") && !once.contains("== Outcome::Failed"),
        "{once}"
    );
}

#[test]
fn after_read_fetches_at_most_once_per_two_seconds() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    let mut fetches = 0;
    for _ in 0..100 {
        if s.trigger(Trigger::AfterRead, t0, true) {
            fetches += 1;
        }
    }
    if s.finish(&fetched(None), t0, true) || s.due(t0, true) {
        fetches += 1;
    }
    assert_eq!(fetches, 1, "inside the floor nothing more starts");
    assert_eq!(
        s.deadline(),
        Some(t0 + AFTER_READ_FLOOR),
        "one deferred fetch waits for the floor"
    );
    assert!(!s.due(t0 + Duration::from_millis(1_999), true));
    assert!(s.due(t0 + AFTER_READ_FLOOR, true), "then exactly one more");
    fetches += 1;
    assert!(!s.finish(&fetched(None), t0 + AFTER_READ_FLOOR, true));
    assert!(!s.due(t0 + Duration::from_secs(10), true));
    assert_eq!(s.deadline(), None);
    assert_eq!(fetches, 2);
    // Outside the floor, an AfterRead starts at once again.
    assert!(s.trigger(Trigger::AfterRead, t0 + Duration::from_secs(10), true));
}

#[test]
fn a_deferred_after_read_is_dropped_without_a_credential() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::AfterRead, t0, true));
    assert!(!s.finish(&fetched(None), t0, true));
    assert!(!s.trigger(Trigger::AfterRead, t0, true));
    assert!(!s.due(t0 + AFTER_READ_FLOOR, false));
    assert_eq!(s.deadline(), None);
}

#[test]
fn a_held_marks_lock_delays_at_most_about_two_seconds() {
    let dir = scratch("held-lock");
    let scope = marks_scope("agent-1", "account-1");
    update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)]));
    let holder = std::fs::OpenOptions::new()
        .write(true)
        .open(dir.join(MARKS_LOCK_FILE))
        .unwrap();
    holder.lock().unwrap();
    take_logged();
    let started = Instant::now();
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, 6)])).len(),
        1,
        "merged without the lock"
    );
    let waited = started.elapsed();
    assert!(
        waited >= Duration::from_millis(1_500) && waited < Duration::from_secs(4),
        "{waited:?}"
    );
    assert!(take_logged()
        .iter()
        .any(|l| l.contains("marks lock unavailable")));
    drop(holder);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn stale_temp_files_are_removed_under_the_lock() {
    let dir = scratch("stale-tmp");
    std::fs::create_dir_all(&dir).unwrap();
    let old = dir.join(format!("{MARKS_FILE}.tmp-1-2-3"));
    let fresh = dir.join(format!("{MARKS_FILE}.tmp-4-5-6"));
    let other = dir.join("unrelated.tmp-1");
    for p in [&old, &fresh, &other] {
        std::fs::write(p, b"x").unwrap();
    }
    let two_minutes_ago = std::time::SystemTime::now() - Duration::from_secs(120);
    for p in [&old, &other] {
        std::fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(two_minutes_ago)
            .unwrap();
    }
    update_marks_file(
        &dir,
        &marks_scope("agent-1", "account-1"),
        &unread(&[(ID_A, 5)]),
    );
    assert!(!old.exists(), "an old temp file is removed");
    assert!(
        fresh.exists(),
        "a recent one may belong to a writer in progress"
    );
    assert!(other.exists(), "only this file's temp files");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn unread_keeps_at_most_200_entries() {
    let entries: Vec<String> = (0..250)
        .map(|i| {
            format!(
                r#"{{"id":"0b9f3c1e-0000-4000-8000-{i:012}","activitySeq":"{}"}}"#,
                i + 1
            )
        })
        .collect();
    let body = format!(
        r#"{{"count":250,"open":1,"unread":[{}]}}"#,
        entries.join(",")
    );
    let u = parse_unread(&body).unwrap();
    assert_eq!(u.count, 250, "the count is the true count");
    assert_eq!(u.unread.len(), 200);
    assert_eq!(u.unread[199].1, 200, "the first 200, in the server's order");
}

#[test]
fn activity_seq_accepts_digits_only() {
    // Digits only: no sign, no spaces, not empty. Leading zeros are accepted
    // as the same number ("05" is 5): the value, not the spelling, is compared.
    let parse = |seq: &str| {
        let body =
            format!(r#"{{"count":1,"open":1,"unread":[{{"id":"{ID_A}","activitySeq":"{seq}"}}]}}"#);
        parse_unread(&body).unwrap().unread.first().map(|(_, s)| *s)
    };
    for bad in ["+5", " 5", "5 ", "", "-0", "5.0", "٥"] {
        assert_eq!(parse(bad), None, "{bad:?}");
    }
    assert_eq!(parse("05"), Some(5));
    assert_eq!(parse("0"), Some(0));
}

// ---- the driver ---------------------------------------------------------------

#[tokio::test]
async fn the_driver_runs_one_fetch_and_one_follow_up_for_triggers_during_a_slow_fetch() {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let fetches = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (r, e, f) = (release.clone(), events.clone(), fetches.clone());
    let fetch = move || {
        let (r, e, f) = (r.clone(), e.clone(), f.clone());
        async move {
            let n = f.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            e.lock().unwrap().push(format!("fetch {n}"));
            if n == 1 {
                r.notified().await;
            }
            Outcome::Fetched(summary(n as u64, 0, None, &[]))
        }
    };
    let e2 = events.clone();
    let publish = move |o: Outcome| {
        let e = e2.clone();
        async move {
            if let Outcome::Fetched(u) = o {
                e.lock().unwrap().push(format!("publish {}", u.count));
            }
        }
    };
    let driver = tokio::spawn(supervise(rx, || true, fetch, publish));
    tx.send(Trigger::Credential).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    for _ in 0..20 {
        tx.send(Trigger::Hint(REV_1.into())).unwrap();
        tx.send(Trigger::WindowShown).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    release.notify_one();
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(tx);
    tokio::time::timeout(Duration::from_secs(2), driver)
        .await
        .expect("the loop ends when the channel closes")
        .unwrap();
    assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(
        *events.lock().unwrap(),
        vec!["fetch 1", "publish 1", "fetch 2", "publish 2"]
    );
}

#[tokio::test]
async fn the_driver_restarts_after_a_panic_and_fetches_on_the_next_trigger() {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let published = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
    let c = calls.clone();
    let fetch = move || {
        let c = c.clone();
        async move {
            if c.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                panic!("injected");
            }
            Outcome::Fetched(summary(7, 0, None, &[]))
        }
    };
    let p = published.clone();
    let publish = move |o: Outcome| {
        let p = p.clone();
        async move {
            if let Outcome::Fetched(u) = o {
                p.lock().unwrap().push(u.count);
            }
        }
    };
    take_logged();
    let driver = tokio::spawn(supervise(rx, || true, fetch, publish));
    tx.send(Trigger::AfterRead).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    tx.send(Trigger::Credential).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(tx);
    tokio::time::timeout(Duration::from_secs(2), driver)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        *published.lock().unwrap(),
        vec![7],
        "the fetch after the restart works"
    );
    let logged = take_logged();
    let restarts: Vec<_> = logged.iter().filter(|l| l.contains("restarted")).collect();
    assert_eq!(restarts.len(), 1, "{logged:?}");
    assert!(
        !restarts[0].contains("injected"),
        "no panic payload in the log"
    );
}

#[test]
fn an_undeliverable_trigger_is_logged_once() {
    take_logged();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Trigger>();
    drop(rx);
    let reported = std::sync::atomic::AtomicBool::new(false);
    for _ in 0..3 {
        deliver(&tx, Trigger::AfterRead, &reported);
    }
    let lines: Vec<_> = take_logged()
        .into_iter()
        .filter(|l| l.contains("not delivered"))
        .collect();
    assert_eq!(lines.len(), 1);
}

#[test]
fn a_deferred_read_is_dropped_when_the_server_asks_for_a_pause() {
    for pause in [Outcome::RateLimited, Outcome::Unavailable] {
        let t0 = Instant::now();
        let mut s = Scheduler::default();
        assert!(s.trigger(Trigger::AfterRead, t0, true), "the read fetches");
        assert!(!s.trigger(Trigger::AfterRead, t0, true), "a second read inside the floor waits");
        assert!(!s.finish(&pause, t0, true), "{pause:?}");
        assert_eq!(s.deadline(), None, "{pause:?}: nothing waits");
        assert!(!s.due(t0 + AFTER_READ_FLOOR, true), "{pause:?}: no fetch after the floor");
        assert!(s.trigger(Trigger::AfterRead, t0 + AFTER_READ_FLOOR, true), "{pause:?}: a new trigger fetches");
    }
}

#[test]
fn a_deferred_read_waits_for_the_next_credential_after_unauthorized() {
    let t0 = Instant::now();
    let mut s = Scheduler::default();
    assert!(s.trigger(Trigger::AfterRead, t0, true));
    assert!(!s.trigger(Trigger::AfterRead, t0, true));
    assert!(!s.finish(&Outcome::Unauthorized, t0, true));
    assert!(!s.due(t0 + AFTER_READ_FLOOR, true), "dropped while the credential is refused");
    assert_eq!(s.deadline(), None);
    assert!(!s.trigger(Trigger::AfterRead, t0 + AFTER_READ_FLOOR * 2, true));
    assert!(s.trigger(Trigger::Credential, t0 + AFTER_READ_FLOOR * 2, true), "the next credential fetches");
}

#[test]
fn parse_unread_only_accepts_true_on_valid_started_entries() {
    let parsed = parse_unread(
        &serde_json::json!({
            "count": 4, "open": 4, "unread": [
                {"id": ID_A.to_uppercase(), "activitySeq": "1", "started": true},
                {"id": ID_B, "activitySeq": "2", "started": false},
                {"id": ID_C, "activitySeq": "3", "started": "true"},
                {"id": ID_B, "activitySeq": "4"},
                {"id": ID_C, "activitySeq": "bad", "started": true}
            ]
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(parsed.started, BTreeSet::from([ID_A.to_owned()]));
    assert_eq!(parsed.unread.len(), 4);
}

fn started_summary(ids: &[&str]) -> Unread {
    let mut u = summary(2, 2, None, &[(ID_A, 1), (ID_B, 2)]);
    u.started = ids.iter().map(|id| id.to_string()).collect();
    u
}

fn fetch_with_marks(shown: &mut Shown, u: Unread, marks: BTreeMap<String, u64>) -> Effects {
    apply_with(shown, &Outcome::Fetched(u), false, |entries| {
        plan_notices(Some(&marks), entries).passed
    })
}

#[test]
fn a_started_request_raises_the_started_notice_and_targets_it() {
    let mut shown = Shown::default();
    let effects = fetch_with_marks(
        &mut shown,
        started_summary(&[ID_A, ID_B]),
        BTreeMap::from([(ID_B.to_owned(), 2)]),
    );
    assert_eq!(effects.notice, Some(Notice::RequestStarted));
    assert_eq!(shown.open_target.as_deref(), Some(ID_A));
}

#[test]
fn a_further_message_on_an_unread_started_request_keeps_the_started_notice() {
    // Never read, so it is still "IT sent you a message", not a reply.
    let mut shown = Shown::default();
    let effects = fetch_with_marks(
        &mut shown,
        started_summary(&[ID_A]),
        // Marked at an earlier message; the new one (seq 1) passes it.
        BTreeMap::from([(ID_A.to_owned(), 0), (ID_B.to_owned(), 2)]),
    );
    assert_eq!(effects.notice, Some(Notice::RequestStarted));
    assert_eq!(shown.open_target.as_deref(), Some(ID_A));
}

#[test]
fn two_started_requests_raise_one_started_notice_and_target_none() {
    let mut shown = Shown {
        open_target: Some(ID_A.to_owned()),
        ..Shown::default()
    };
    let effects = fetch_with_marks(&mut shown, started_summary(&[ID_A, ID_B]), BTreeMap::new());
    assert_eq!(effects.notice, Some(Notice::RequestStarted));
    assert_eq!(shown.open_target, None);
}

#[test]
fn a_started_request_and_a_reply_raise_one_notice() {
    let mut shown = Shown::default();
    let effects = fetch_with_marks(&mut shown, started_summary(&[ID_B]), BTreeMap::new());
    assert_eq!(effects.notice, Some(Notice::RequestStarted));
    assert_eq!(shown.open_target.as_deref(), Some(ID_B));
    let reply = fetch_with_marks(
        &mut shown,
        started_summary(&[ID_B]),
        BTreeMap::from([(ID_B.to_owned(), 2)]),
    );
    assert_eq!(reply.notice, Some(Notice::RequestReply));
    assert_eq!(shown.open_target, None);
}

#[test]
fn an_api_without_started_raises_the_reply_notice() {
    let mut shown = Shown {
        open_target: Some(ID_B.to_owned()),
        ..Shown::default()
    };
    let u = parse_unread(
        &serde_json::json!({
            "count": 1, "open": 1, "unread": [{"id": ID_A, "activitySeq": "1"}]
        })
        .to_string(),
    )
    .unwrap();
    assert!(u.started.is_empty());
    let effects = fetch_with_marks(&mut shown, u, BTreeMap::new());
    assert_eq!(effects.notice, Some(Notice::RequestReply));
    assert_eq!(shown.open_target, None);
}

#[test]
fn the_target_clears_when_read_or_unavailable() {
    let mut shown = Shown {
        open_target: Some(ID_A.to_owned()),
        ..Shown::default()
    };
    let unread = Outcome::Fetched(started_summary(&[ID_A]));
    let quiet = apply_with(&mut shown, &unread, false, |_| BTreeSet::new());
    assert_eq!(quiet.notice, None);
    assert_eq!(shown.open_target.as_deref(), Some(ID_A));
    let focused = apply_with(&mut shown, &unread, true, |_| {
        BTreeSet::from([ID_B.to_owned()])
    });
    assert_eq!(focused.notice, None);
    assert_eq!(shown.open_target.as_deref(), Some(ID_A));
    let mut unavailable = shown.clone();
    apply_with(
        &mut unavailable,
        &Outcome::Unavailable,
        false,
        |_| unreachable!(),
    );
    assert_eq!(unavailable.open_target, None);
    apply_with(
        &mut shown,
        &Outcome::Fetched(started_summary(&[])),
        false,
        |_| BTreeSet::new(),
    );
    assert_eq!(shown.open_target, None);
}

#[test]
fn the_tray_opens_the_target_request() {
    let lib = include_str!("lib.rs");
    let left = lib.split_once("button: tauri::tray::MouseButton::Left,").unwrap().1
        .split_once("});").unwrap().0;
    let menu = lib.split_once("\"my_requests\" => {").unwrap().1
        .split_once("\"send_request\" =>").unwrap().0;
    for (arm, handle) in [(left, "click_handle"), (menu, "menu_handle")] {
        let target = arm.find("if let Some(id) = crate::requests_unread::open_target()")
            .expect("the tray reads the current target");
        let emit = arm.find(&format!("notify::emit_open_request(&{handle}, id)")).unwrap();
        let show = arm.find(&format!("show_window(&{handle})")).unwrap();
        assert!(target < emit && emit < show, "{arm}");
        assert_eq!(arm.matches("show_window(").count(), 1);
        assert!(arm[..show].trim_end().ends_with('}'), "show outside the target branch: {arm}");
    }
    assert!(!left.contains("SHOW_REQUESTS_EVENT"));
    assert!(menu.contains("} else if let Err(e) = menu_handle.emit(notify::SHOW_REQUESTS_EVENT, ())"));
}
