mod support;
use osn_companion::wsjtx_ini::{instances_in, parse, sender, Sender};
use support::Dir;

#[test]
fn the_udp_server_address_and_port_are_read_from_the_configuration_section() {
    let ini = "[General]\nUDPServer=10.0.0.9\n\n[Configuration]\nMyCall=K1ABC\nMyGrid=FN42\nUDPServer=224.0.0.73\nUDPServerPort=2240\nUDPTTL=1\n\n[MainWindow]\nUDPServerPort=9\n";
    assert_eq!(parse(ini), Some(("224.0.0.73".to_string(), 2240)));
}

#[test]
fn what_wsjtx_leaves_out_is_its_own_default() {
    assert_eq!(parse("[Configuration]\nUDPServer=224.0.0.1\n"), Some(("224.0.0.1".to_string(), 2237)));
    assert_eq!(parse("[Configuration]\r\nUDPServerPort=2238\r\n"), Some(("127.0.0.1".to_string(), 2238)));
    assert_eq!(parse("[Configuration]\nUDPServer=224.0.0.1\nUDPServerPort=lots\n"), Some(("224.0.0.1".to_string(), 2237)));
}

#[test]
fn a_file_without_the_udp_settings_says_nothing() {
    assert_eq!(parse(""), None);
    assert_eq!(parse("[Configuration]\nMyCall=K1ABC\n"), None);
}

#[test]
fn a_settings_file_that_does_not_say_sends_to_the_programs_default() {
    assert_eq!(sender("JTDX", "[Configuration]\nMyCall=K1ABC\n"), Sender { name: "JTDX".into(), addr: "127.0.0.1".into(), port: 2237 });
    assert_eq!(sender("WSJT-X", "[Configuration]\nUDPServer=224.0.0.73\n").addr, "224.0.0.73");
}

#[test]
fn every_instance_started_with_a_rig_name_is_found_by_its_settings_file_or_folder() {
    let dir = Dir::new("ini");
    for name in ["WSJT-X - IC-7300.ini", "JTDX - FT-991.ini", "WSJT-X.ini", "Other.ini", "WSJT-X-old.ini", "WSJT-X - .ini"] {
        std::fs::write(dir.path().join(name), "").unwrap();
    }
    // On Windows each instance has a folder holding its file.
    std::fs::create_dir_all(dir.path().join("WSJT-X - K3")).unwrap();
    let mut found = instances_in(dir.path(), true);
    found.sort();
    assert_eq!(found, ["JTDX", "JTDX - FT-991", "WSJT-X", "WSJT-X - IC-7300", "WSJT-X - K3"]);
}

/// Before the first screen is passed only WSJT-X.ini is read, and of it only the UDP address
/// and port (the owner, 2026-12-09, review M1).
#[test]
fn before_the_first_screen_only_wsjtx_ini_is_looked_at() {
    let dir = Dir::new("ini");
    for name in ["WSJT-X - IC-7300.ini", "JTDX.ini", "WSJT-X.ini"] {
        std::fs::write(dir.path().join(name), "").unwrap();
    }
    assert_eq!(instances_in(dir.path(), false), ["WSJT-X"]);
}

#[test]
fn only_the_udp_address_and_port_are_taken_from_a_settings_file() {
    let s = sender("WSJT-X", "[Configuration]\nMyCall=K1ABC\nMyGrid=FN42\nUDPServer=224.0.0.73\nUDPServerPort=2240\n");
    assert_eq!(s, Sender { name: "WSJT-X".into(), addr: "224.0.0.73".into(), port: 2240 });
}
