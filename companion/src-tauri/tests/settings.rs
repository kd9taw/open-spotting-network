mod support;
use osn_companion::settings::Settings;
use support::Dir;

#[test]
fn a_first_run_sends_outcomes_shows_scores_and_uses_only_the_coarse_locator() {
    let dir = Dir::new("settings");
    let s = Settings::load(&dir.path().join("settings.json"));
    // Decision 47: outcomes are sent unless the operator turns them off. Scores are shown
    // unless the operator turns them off (owner's request 2026-12-06).
    assert!(s.show_scores);
    assert!(s.send_outcomes);
    assert_eq!(s.server, "https://api.openspotting.org");
    assert_eq!((s.udp_addr.as_str(), s.udp_port), ("", 2237), "follow WSJT-X");
    assert_eq!((s.power_w, s.antenna_kind.as_str(), s.antenna_note.as_str(), s.grid_fine.clone()), (None, "", "", None));
    assert_eq!(s, Settings::default());
}

#[test]
fn settings_come_back_as_they_were_saved() {
    let dir = Dir::new("settings");
    let path = dir.path().join("deeper").join("settings.json");
    let s = Settings {
        show_scores: true, send_outcomes: true, server: "http://127.0.0.1:8787".into(), udp_addr: "224.0.0.1".into(), udp_port: 2240,
        power_w: Some(25.0), antenna_kind: "endfed".into(), antenna_note: "sloping, 8 m up".into(),
        antenna_height_m: Some(8.0), antenna_direction: "fixed".into(), antenna_gain_dbi: Some(2.0), antenna_mount: "raised".into(), antenna_radials: Some(4), height_unit: "ft".into(), grid_fine: Some("EN52wa".into()),
        first_run_seen: true, files_from: Some(1_796_400_000), upgrade_notice: Some(true), send_heard: Some(false), heard_notice: Some(true), take_part: Some(false), heard_from: Some(1_796_400_060), hours_from: Some(1_796_400_061), history_notice: Some(true),
    };
    s.save(&path).unwrap();
    assert_eq!(Settings::load(&path), s);
}

#[test]
fn a_file_that_cannot_be_read_as_settings_means_the_defaults() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    std::fs::write(&path, "{\"show_scores\": tr").unwrap();
    assert_eq!(Settings::load(&path), Settings::default());
}

#[test]
fn a_file_from_an_older_version_keeps_what_it_has_and_defaults_the_rest() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    std::fs::write(&path, "{\"udp_port\": 2238}").unwrap();
    let s = Settings::load(&path);
    assert_eq!(s.udp_port, 2238);
    assert!(s.show_scores && s.send_outcomes);
}

#[test]
fn the_first_run_screen_counts_as_unseen_until_the_operator_answers_it() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    // A new install, and an install from before the screen existed, have not seen it.
    assert!(!Settings::default().first_run_seen);
    std::fs::write(&path, "{\"send_outcomes\": true, \"udp_port\": 2238}").unwrap();
    assert!(!Settings::load(&path).first_run_seen);
    // Seeing it changes nothing else: sending stays as it was (decision 87).
    let seen = Settings { first_run_seen: true, ..Settings::load(&path) };
    seen.save(&path).unwrap();
    let back = Settings::load(&path);
    assert!(back.first_run_seen && back.send_outcomes);
    assert_eq!(back, Settings { first_run_seen: true, udp_port: 2238, ..Settings::default() });
}

#[test]
fn station_details_are_checked_before_they_are_kept() {
    let ok = Settings { power_w: Some(100.0), antenna_kind: "yagi".into(), antenna_note: "x".repeat(80), antenna_height_m: Some(12.0), antenna_direction: "rotatable".into(), antenna_gain_dbi: Some(7.5), grid_fine: Some("EN52wa".into()), ..Default::default() };
    assert_eq!(ok.validate(), Ok(()));
    assert_eq!(Settings::default().validate(), Ok(()));
    for bad in [
        Settings { antenna_kind: "longwire".into(), ..Default::default() },
        Settings { antenna_note: "x".repeat(81), ..Default::default() },
        Settings { antenna_height_m: Some(-1.0), ..Default::default() },
        Settings { antenna_height_m: Some(301.0), ..Default::default() },
        Settings { antenna_direction: "north".into(), ..Default::default() },
        Settings { antenna_mount: "tower".into(), ..Default::default() },
        Settings { antenna_radials: Some(501), ..Default::default() },
        Settings { height_unit: "yd".into(), ..Default::default() },
        Settings { antenna_gain_dbi: Some(41.0), ..Default::default() },
        Settings { antenna_gain_dbi: Some(f64::INFINITY), ..Default::default() },
        Settings { power_w: Some(-5.0), ..Default::default() },
        Settings { power_w: Some(f64::NAN), ..Default::default() },
        Settings { power_w: Some(0.005), ..Default::default() },
        Settings { power_w: Some(2000.5), ..Default::default() },
        Settings { grid_fine: Some("5252".into()), ..Default::default() },
        Settings { grid_fine: Some("EN5".into()), ..Default::default() },
        Settings { grid_fine: Some("EN52wa37".into()), ..Default::default() },
        Settings { antenna_note: "two\nlines".into(), ..Default::default() },
        Settings { udp_addr: "wsjtx.local".into(), ..Default::default() },
        Settings { udp_port: 0, ..Default::default() },
        Settings { server: "ftp://example.org".into(), ..Default::default() },
    ] {
        assert!(bad.validate().is_err(), "{bad:?}");
    }
}

#[test]
fn a_vertical_can_say_how_it_is_mounted_and_how_many_radials_it_has() {
    for mount in ["ground", "raised"] {
        let s = Settings { antenna_kind: "vertical".into(), antenna_mount: mount.into(), antenna_radials: Some(16), height_unit: "ft".into(), ..Default::default() };
        assert_eq!(s.validate(), Ok(()));
    }
}

#[test]
fn a_saved_choice_not_to_show_scores_is_kept() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    Settings { show_scores: false, ..Default::default() }.save(&path).unwrap();
    assert!(!Settings::load(&path).show_scores);
    std::fs::write(&path, "{\"show_scores\": false, \"send_outcomes\": true}").unwrap();
    assert!(!Settings::load(&path).show_scores);
}

#[test]
fn a_saved_choice_to_send_nothing_is_kept() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    std::fs::write(&path, "{\"send_outcomes\": false}").unwrap();
    assert!(!Settings::load(&path).send_outcomes);
}

#[test]
fn a_locator_saved_in_lower_case_by_an_earlier_version_loads_in_the_usual_form() {
    let dir = std::env::temp_dir().join(format!("osn-locator-case-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("settings.json");
    Settings { grid_fine: Some("en52WA".into()), ..Default::default() }.save(&path).unwrap();
    assert_eq!(Settings::load(&path).grid_fine.as_deref(), Some("EN52wa"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn power_is_accepted_over_the_range_the_server_takes() {
    for w in [0.01, 5.0, 2000.0] {
        assert!(Settings { power_w: Some(w), ..Default::default() }.validate().is_ok(), "{w} W");
    }
}

#[test]
fn the_old_default_of_wsjtxs_own_port_becomes_follow_wsjtx_and_a_choice_is_kept() {
    let dir = Dir::new("settings");
    let path = dir.path().join("settings.json");
    std::fs::write(&path, r#"{"udp_addr": "127.0.0.1", "udp_port": 2237}"#).unwrap();
    assert_eq!(Settings::load(&path).udp_addr, "");
    for (addr, port) in [("127.0.0.1", 2238), ("224.0.0.1", 2237), ("192.168.1.5", 2237)] {
        std::fs::write(&path, format!(r#"{{"udp_addr": "{addr}", "udp_port": {port}}}"#)).unwrap();
        let s = Settings::load(&path);
        assert_eq!((s.udp_addr.as_str(), s.udp_port), (addr, port));
    }
}

#[test]
fn an_empty_udp_address_is_valid() {
    assert_eq!(Settings { udp_addr: String::new(), ..Default::default() }.validate(), Ok(()));
}
