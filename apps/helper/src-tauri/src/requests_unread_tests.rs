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
        s.trigger(Trigger::AfterRead, t0, true),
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
    assert_eq!(p.notify, 0);
    assert_eq!(
        p.marks,
        BTreeMap::from([(ID_A.to_string(), 5), (ID_B.to_string(), 9)])
    );
}

#[test]
fn reply_notice_fires_once_per_request_sequence() {
    let marks = plan_notices(None, &unread(&[(ID_A, 5)])).marks;
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 7)]));
    assert_eq!(p.notify, 1);
    let again = plan_notices(Some(&p.marks), &unread(&[(ID_A, 7)]));
    assert_eq!(
        again.notify, 0,
        "the same request and sequence is not notified twice"
    );
}

#[test]
fn a_later_commit_with_a_lower_sequence_on_a_different_request_still_raises_a_notice() {
    let marks = BTreeMap::from([(ID_A.to_string(), 11u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 11), (ID_B, 10)]));
    assert_eq!(p.notify, 1, "B's 10 is new for B even though A is at 11");
}

#[test]
fn several_requests_in_one_fetch_count_once_each() {
    let marks = BTreeMap::from([(ID_A.to_string(), 1u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 4), (ID_B, 5), (ID_C, 6)]));
    assert_eq!(p.notify, 3);
}

#[test]
fn marks_never_go_backwards() {
    let marks = BTreeMap::from([(ID_A.to_string(), 9u64)]);
    let p = plan_notices(Some(&marks), &unread(&[(ID_A, 3)]));
    assert_eq!(p.notify, 0);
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
        update_marks_file(&dir, &scope, &unread(&[(ID_A, u64::MAX)])),
        0,
        "first run"
    );
    let text = std::fs::read_to_string(dir.join(MARKS_FILE)).unwrap();
    assert!(
        text.contains("\"18446744073709551615\""),
        "stored as a decimal string: {text}"
    );
    assert_eq!(
        update_marks_file(&dir, &scope, &unread(&[(ID_A, u64::MAX)])),
        0
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_marks_file_is_replaced_atomically_and_leaves_no_temp_files() {
    let dir = scratch("atomic");
    let scope = marks_scope("agent-1", "account-1");
    update_marks_file(&dir, &scope, &unread(&[(ID_A, 1)]));
    assert_eq!(update_marks_file(&dir, &scope, &unread(&[(ID_A, 2)])), 1);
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
    assert_eq!(update_marks_file(&dir, &a, &unread(&[(ID_A, 5)])), 0);
    assert_eq!(update_marks_file(&dir, &a, &unread(&[(ID_A, 6)])), 1);
    for other in [
        marks_scope("agent-2", "account-1"),
        marks_scope("agent-1", "account-2"),
    ] {
        assert_ne!(other, a);
        assert_eq!(
            update_marks_file(&dir, &other, &unread(&[(ID_A, 9), (ID_B, 3)])),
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
            update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)])),
            0,
            "{tag}: initialised, no notice"
        );
        assert_eq!(
            update_marks_file(&dir, &scope, &unread(&[(ID_A, 6)])),
            1,
            "{tag}: replaced with a working file"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
    // A directory where the file should be: no panic, no notice.
    let dir = scratch("dir-in-the-way");
    std::fs::create_dir_all(dir.join(MARKS_FILE)).unwrap();
    assert_eq!(update_marks_file(&dir, &scope, &unread(&[(ID_A, 5)])), 0);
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
        update_marks_file(&dir, &scope, &unread(&[(ID_A, 6), (ID_C, 2)])),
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
    let total: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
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
            notice: false
        }
    );
    assert_eq!(
        shown,
        Shown {
            count: 2,
            open: 3,
            available: true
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
            notice: true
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
    assert!(!seen.notice, "the person is looking at Assist");
    let later = apply_outcome(
        &mut shown,
        &Outcome::Fetched(summary(1, 1, None, &[(ID_A, 6)])),
        &dir,
        &scope,
        false,
    );
    assert!(
        !later.notice,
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
                notice: false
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
            available: false
        },
        "403 clears the badge and hides My requests"
    );
    assert_eq!(
        e,
        Effects {
            publish: true,
            notice: false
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
            available: true
        })
        .as_deref(),
        Some("My requests (2)")
    );
    assert_eq!(
        label(&Shown {
            count: 1,
            open: 0,
            available: true
        }),
        None,
        "nothing open"
    );
    assert_eq!(
        label(&Shown {
            count: 0,
            open: 2,
            available: false
        }),
        None,
        "requests unavailable"
    );
    assert!(Shown {
        count: 1,
        open: 0,
        available: true
    }
    .badged());
    assert!(!Shown {
        count: 0,
        open: 3,
        available: true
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
    assert_eq!(
        calls,
        vec!["show_notice(&app, Notice::RequestReply, partner.as_deref())"]
    );
    assert!(src.contains("let partner = crate::notify::partner_name(&app);"));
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
