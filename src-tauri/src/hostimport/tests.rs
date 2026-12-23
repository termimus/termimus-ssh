use super::*;

const NOW: &str = "2026-12-11T00:00:00+00:00";

fn options() -> ImportOptions {
    ImportOptions {
        format: None,
        target_folder_id: None,
        default_username: "root".into(),
        default_port: 22,
        default_auth: "password".into(),
        duplicates: DuplicatePolicy::Skip,
    }
}

fn host(id: &str, label: &str, address: &str) -> Host {
    Host {
        id: id.into(),
        folder_id: None,
        label: label.into(),
        address: address.into(),
        port: 22,
        username: "root".into(),
        auth_method: "password".into(),
        credential_id: None,
        tags: vec![],
        last_connected_at: None,
        os_icon: None,
        jump_host_id: None,
        created_at: NOW.into(),
        updated_at: NOW.into(),
    }
}

fn folder(id: &str, name: &str, parent: Option<&str>) -> Folder {
    Folder {
        id: id.into(),
        name: name.into(),
        parent_id: parent.map(Into::into),
        created_at: NOW.into(),
        updated_at: NOW.into(),
    }
}

fn key_item(id: &str, name: &str, kind: &str) -> KeychainItem {
    KeychainItem {
        id: id.into(),
        kind: kind.into(),
        name: name.into(),
        key_type: String::new(),
        public_key: String::new(),
        fingerprint: String::new(),
        username: None,
        created_at: NOW.into(),
        updated_at: NOW.into(),
    }
}

fn plan(text: &str, opts: &ImportOptions, hosts: &[Host], folders: &[Folder], keys: &[KeychainItem]) -> (ImportPreview, ImportPlan) {
    plan_import(text, opts, &Existing { hosts, folders, keychain: keys }, NOW).unwrap()
}

fn statuses(p: &ImportPreview) -> Vec<RowStatus> {
    p.rows.iter().map(|r| r.status).collect()
}

#[test]
fn csv_split_handles_quotes_newlines_and_crlf() {
    let text = "label,address\r\n\"web, primary\",10.0.0.1\r\n\"say \"\"hi\"\"\nthere\",10.0.0.2\r\n\r\n";
    let records = split_csv(text, ',').unwrap();
    assert_eq!(records.len(), 3);
    assert_eq!(records[1], (2, vec!["web, primary".to_string(), "10.0.0.1".to_string()]));
    assert_eq!(records[2], (3, vec!["say \"hi\"\nthere".to_string(), "10.0.0.2".to_string()]));
    assert!(split_csv("a,\"b", ',').is_err());
}

#[test]
fn csv_comment_lines_are_ignored() {
    let text = "# Termimus template, edit below\n# auth: password, private_key or agent\nlabel,address\n# example\nweb,10.0.0.1\n";
    let (preview, plan) = plan(text, &options(), &[], &[], &[]);
    assert_eq!(preview.format, ImportFormat::Csv);
    assert_eq!(statuses(&preview), vec![RowStatus::New]);
    assert_eq!(plan.hosts[0].label, "web");
    assert_eq!(preview.rows[0].line, 5);
}

#[test]
fn the_downloadable_template_parses() {
    let text = include_str!("../../../src/assets/host-import-template.csv");
    let keys = [key_item("k1", "deploy-key", "private_key")];
    let (preview, plan) = plan(text, &options(), &[], &[], &keys);
    assert_eq!(preview.format, ImportFormat::Csv);
    assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
    assert!(preview.rows.iter().all(|r| r.status == RowStatus::New), "{:?}", preview.rows);
    assert_eq!(plan.hosts.len(), 5);
    let bastion = plan.hosts.iter().find(|h| h.label == "Bastion").unwrap();
    assert!(plan.hosts.iter().filter(|h| h.label != "Bastion" && h.label != "Homelab NAS")
        .all(|h| h.jump_host_id.as_deref() == Some(bastion.id.as_str())));
}

#[test]
fn ssh_config_hosts_import_with_jump_hosts_and_notes() {
    let text = "Host web\n  HostName 10.0.0.11\n  User deploy\n  ProxyJump bastion\n  IdentityFile ~/.ssh/web\n\nHost bastion\n  HostName 203.0.113.10\n  Port 2200\n\nHost *\n  User ops\n";
    let mut opts = options();
    opts.default_auth = "agent".into();
    let (preview, plan) = plan(text, &opts, &[], &[], &[]);
    assert_eq!(preview.format, ImportFormat::SshConfig);
    assert_eq!(statuses(&preview), vec![RowStatus::New, RowStatus::New]);
    let bastion = plan.hosts.iter().find(|h| h.label == "bastion").unwrap();
    assert_eq!((bastion.address.as_str(), bastion.port, bastion.username.as_str()), ("203.0.113.10", 2200, "ops"));
    let web = plan.hosts.iter().find(|h| h.label == "web").unwrap();
    assert_eq!(web.jump_host_id.as_deref(), Some(bastion.id.as_str()));
    assert_eq!(web.auth_method, "agent");
    assert!(preview.rows[0].messages.iter().any(|m| m.contains("IdentityFile")));
}

#[test]
fn detects_csv_by_its_address_header() {
    assert_eq!(detect_format("label,address,port\nweb,10.0.0.1,22"), ImportFormat::Csv);
    assert_eq!(detect_format("Name;Host\nweb;10.0.0.1"), ImportFormat::Csv);
    assert_eq!(detect_format("# servers\nroot@10.0.0.1:2222 web"), ImportFormat::List);
    assert_eq!(detect_format("10.0.0.1\n10.0.0.2"), ImportFormat::List);
    assert_eq!(detect_format("Host web\n  HostName 10.0.0.1\n"), ImportFormat::SshConfig);
}

#[test]
fn list_lines_accept_user_port_label_and_ipv6() {
    let rows = parse_list("# comment\n\nadmin@10.0.0.1:2222 Web server\nfe80::1\nme@[2001:db8::1]:2200 v6\nhost.example");
    let targets: Vec<_> = rows
        .iter()
        .map(|r| (r.line, r.username.clone(), r.address.clone(), r.port.clone(), r.label.clone()))
        .collect();
    assert_eq!(
        targets,
        vec![
            (3, Some("admin".into()), "10.0.0.1".into(), Some("2222".into()), Some("Web server".into())),
            (4, None, "fe80::1".into(), None, None),
            (5, Some("me".into()), "2001:db8::1".into(), Some("2200".into()), Some("v6".into())),
            (6, None, "host.example".into(), None, None),
        ]
    );
}

#[test]
fn csv_rows_get_defaults_tags_and_warnings() {
    let text = "\u{feff}Label;Address;Port;User;Tags;Password;Notes\nweb;10.0.0.1;;;prod, web;secret;x\n";
    let (preview, plan) = plan(text, &options(), &[], &[], &[]);
    assert_eq!(preview.format, ImportFormat::Csv);
    assert_eq!(statuses(&preview), vec![RowStatus::New]);
    let h = &plan.hosts[0];
    assert_eq!((h.label.as_str(), h.address.as_str(), h.port, h.username.as_str()), ("web", "10.0.0.1", 22, "root"));
    assert_eq!(h.tags, vec!["prod", "web"]);
    assert_eq!(h.credential_id, None);
    // The password column is reported and never read into the host.
    assert!(preview.warnings.iter().any(|w| w.contains("Password")));
    assert!(preview.warnings.iter().any(|w| w.contains("Notes")));
}

#[test]
fn invalid_rows_are_errors_and_not_imported() {
    let text = "address,port,auth\n10.0.0.1,99999,\n,22,\n10.0.0.3,22,telnet\nbad host,22,\n10.0.0.5,22,private_key\n10.0.0.6,22,agent\n";
    let (preview, plan) = plan(text, &options(), &[], &[], &[]);
    assert_eq!(
        statuses(&preview),
        vec![RowStatus::Error, RowStatus::Error, RowStatus::Error, RowStatus::Error, RowStatus::Error, RowStatus::New]
    );
    assert_eq!(plan.hosts.len(), 1);
    assert_eq!(plan.hosts[0].auth_method, "agent");
    assert_eq!(preview.rows[0].line, 2);
}

#[test]
fn duplicates_follow_the_policy() {
    let saved = [host("h1", "Web", "10.0.0.1")];
    let text = "label,address,tags\nWeb renamed,10.0.0.1,new\nOther,10.0.0.2,\nOther again,10.0.0.2,\n";

    let (p, plan_skip) = plan(text, &options(), &saved, &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Skip, RowStatus::New, RowStatus::Skip]);
    assert_eq!(plan_skip.hosts.len(), 1);

    let mut opts = options();
    opts.duplicates = DuplicatePolicy::Update;
    let (p, plan_update) = plan(text, &opts, &saved, &[], &[]);
    assert_eq!(statuses(&p)[0], RowStatus::Update);
    let updated = plan_update.hosts.iter().find(|h| h.id == "h1").unwrap();
    assert_eq!(updated.label, "Web renamed");
    assert_eq!(updated.tags, vec!["new"]);
    assert_eq!(updated.created_at, NOW);

    opts.duplicates = DuplicatePolicy::Create;
    let (p, plan_create) = plan(text, &opts, &saved, &[], &[]);
    assert_eq!(statuses(&p)[0], RowStatus::New);
    assert!(plan_create.hosts.iter().all(|h| h.id != "h1"));
}

#[test]
fn group_paths_reuse_existing_groups_and_create_missing_ones() {
    let folders = [folder("f-root", "Clients", None), folder("f-prod", "prod", Some("f-root"))];
    let mut opts = options();
    opts.target_folder_id = Some("f-root".into());
    let text = "address,group\n10.0.0.1,Prod/DB\n10.0.0.2,Prod/DB\n10.0.0.3,\n10.0.0.4,Staging\n";
    let (preview, plan) = plan(text, &opts, &[], &folders, &[]);

    assert_eq!(preview.new_folders, 2);
    let db = plan.folders.iter().find(|f| f.name == "DB").unwrap();
    assert_eq!(db.parent_id.as_deref(), Some("f-prod"));
    let staging = plan.folders.iter().find(|f| f.name == "Staging").unwrap();
    assert_eq!(staging.parent_id.as_deref(), Some("f-root"));

    let folder_of = |addr: &str| plan.hosts.iter().find(|h| h.address == addr).unwrap().folder_id.clone();
    assert_eq!(folder_of("10.0.0.1"), Some(db.id.clone()));
    assert_eq!(folder_of("10.0.0.2"), Some(db.id.clone()));
    assert_eq!(folder_of("10.0.0.3"), Some("f-root".into()));
}

#[test]
fn groups_of_rows_with_errors_are_not_created() {
    let (preview, plan) = plan("address,port,group\n10.0.0.1,0,Ghost/Deep\n", &options(), &[], &[], &[]);
    assert_eq!(statuses(&preview), vec![RowStatus::Error]);
    assert_eq!(preview.new_folders, 0);
    assert!(plan.folders.is_empty());
}

#[test]
fn keychain_items_set_the_auth_method() {
    let keys = [
        key_item("k1", "prod-key", "private_key"),
        key_item("k2", "ops", "password"),
        key_item("k3", "pub", "public_key"),
        key_item("k4", "dup", "private_key"),
        key_item("k5", "dup", "private_key"),
    ];
    let text = "address,key,auth\n10.0.0.1,Prod-Key,\n10.0.0.2,ops,\n10.0.0.3,pub,\n10.0.0.4,dup,\n10.0.0.5,missing,\n10.0.0.6,prod-key,password\n";
    let (preview, plan) = plan(text, &options(), &[], &[], &keys);
    assert_eq!(
        statuses(&preview),
        vec![RowStatus::New, RowStatus::New, RowStatus::Error, RowStatus::Error, RowStatus::Error, RowStatus::Error]
    );
    assert_eq!((plan.hosts[0].auth_method.as_str(), plan.hosts[0].credential_id.as_deref()), ("private_key", Some("k1")));
    assert_eq!((plan.hosts[1].auth_method.as_str(), plan.hosts[1].credential_id.as_deref()), ("password", Some("k2")));
}

#[test]
fn jump_hosts_resolve_to_rows_in_the_file_or_saved_hosts() {
    let saved = [host("bastion-1", "Bastion", "10.0.0.100")];
    let text = "label,address,jump\nGate,10.0.0.10,\nApp,10.0.0.11,gate\nDb,10.0.0.12,bastion\nLost,10.0.0.13,nowhere\nSelf,10.0.0.14,self\n";
    let (preview, plan) = plan(text, &options(), &saved, &[], &[]);
    assert_eq!(
        statuses(&preview),
        vec![RowStatus::New, RowStatus::New, RowStatus::New, RowStatus::Error, RowStatus::Error]
    );
    let gate = plan.hosts.iter().find(|h| h.label == "Gate").unwrap();
    let jump_of = |label: &str| plan.hosts.iter().find(|h| h.label == label).unwrap().jump_host_id.clone();
    assert_eq!(jump_of("App"), Some(gate.id.clone()));
    assert_eq!(jump_of("Db"), Some("bastion-1".into()));
}

#[test]
fn a_broken_jump_host_marks_its_dependents_as_errors() {
    let text = "label,address,port,jump\nGate,10.0.0.10,abc,\nApp,10.0.0.11,22,Gate\nWeb,10.0.0.12,22,App\n";
    let (preview, plan) = plan(text, &options(), &[], &[], &[]);
    assert_eq!(statuses(&preview), vec![RowStatus::Error, RowStatus::Error, RowStatus::Error]);
    assert!(plan.hosts.is_empty());
}

#[test]
fn a_skipped_jump_host_points_at_the_saved_one() {
    let saved = [host("gate-1", "Gate", "10.0.0.10")];
    let text = "label,address,jump\nGate,10.0.0.10,\nApp,10.0.0.11,Gate\n";
    let (preview, plan) = plan(text, &options(), &saved, &[], &[]);
    assert_eq!(statuses(&preview), vec![RowStatus::Skip, RowStatus::New]);
    assert_eq!(plan.hosts[0].jump_host_id.as_deref(), Some("gate-1"));
}

#[test]
fn rejects_oversized_input_and_missing_address_column() {
    let big = "a".repeat(MAX_IMPORT_BYTES + 1);
    let existing = Existing { hosts: &[], folders: &[], keychain: &[] };
    assert!(plan_import(&big, &options(), &existing, NOW).is_err());

    let mut opts = options();
    opts.format = Some(ImportFormat::Csv);
    assert!(plan_import("label,port\nweb,22\n", &opts, &existing, NOW).is_err());

    opts.format = None;
    opts.target_folder_id = Some("gone".into());
    assert!(plan_import("10.0.0.1", &opts, &existing, NOW).is_err());
}

#[test]
fn updating_with_the_same_auth_keeps_the_saved_credential() {
    let mut web = host("h1", "Web", "10.0.0.1");
    web.credential_id = Some("pw".into());
    let mut db = host("h2", "Db", "10.0.0.2");
    db.auth_method = "private_key".into();
    db.credential_id = Some("key".into());
    let mut app = host("h3", "App", "10.0.0.3");
    app.credential_id = Some("pw2".into());
    let mut opts = options();
    opts.duplicates = DuplicatePolicy::Update;
    let text = "address,auth\n10.0.0.1,password\n10.0.0.2,private_key\n10.0.0.3,agent\n";
    let (preview, plan) = plan(text, &opts, &[web, db, app], &[], &[]);
    assert_eq!(statuses(&preview), vec![RowStatus::Update; 3]);
    let creds: Vec<_> = plan.hosts.iter().map(|h| (h.auth_method.as_str(), h.credential_id.as_deref())).collect();
    assert_eq!(creds, vec![("password", Some("pw")), ("private_key", Some("key")), ("agent", None)]);
}

#[test]
fn updating_without_auth_ignores_the_default_login() {
    let mut db = host("h2", "Db", "10.0.0.2");
    db.auth_method = "agent".into();
    let mut opts = options();
    opts.duplicates = DuplicatePolicy::Update;
    opts.default_auth = "private_key".into();
    let (preview, plan) = plan("label,address\nDb 2,10.0.0.2\n", &opts, &[db], &[], &[]);
    assert_eq!(statuses(&preview), vec![RowStatus::Update]);
    // The preview shows the login the host will have, not the default.
    assert_eq!(preview.rows[0].auth_method, "agent");
    assert_eq!(plan.hosts[0].auth_method, "agent");
}

#[test]
fn addresses_holding_a_port_or_several_columns_are_errors() {
    let (p, _) = plan("label,address\nweb,10.0.0.1:2222\nv6,[2001:db8::1]:22\nok,2001:db8::1\nzone,fe80::1%eth0\n", &options(), &[], &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Error, RowStatus::Error, RowStatus::New, RowStatus::New]);
    // A CSV without a header is read as a list; its lines are not addresses.
    let (p, _) = plan("web,10.0.0.1,root\n", &options(), &[], &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Error]);
}

#[test]
fn tab_separated_files_are_read_as_columns() {
    let (p, plan) = plan("label\taddress\tport\nweb 1\t10.0.0.1\t2222\n\t10.0.0.2\t\n", &options(), &[], &[], &[]);
    assert_eq!(p.format, ImportFormat::Csv);
    let hosts: Vec<_> = plan.hosts.iter().map(|h| (h.label.as_str(), h.address.as_str(), h.port)).collect();
    assert_eq!(hosts, vec![("web 1", "10.0.0.1", 2222), ("10.0.0.2", "10.0.0.2", 22)]);
}

#[test]
fn a_repeated_column_does_not_overwrite_the_first() {
    let (p, plan) = plan("host,ip,user\nweb.example,,ops\n", &options(), &[], &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::New]);
    assert_eq!(plan.hosts[0].address, "web.example");
    assert!(p.warnings.iter().any(|w| w.contains("ip")), "{:?}", p.warnings);
}

#[test]
fn groups_whose_parent_is_missing_count_as_top_level() {
    // The host list shows such a group at the top level.
    let folders = [folder("f1", "Prod", Some("gone"))];
    let (p, plan) = plan("address,group\n10.0.0.1,Prod\n", &options(), &[], &folders, &[]);
    assert_eq!(p.new_folders, 0);
    assert_eq!(plan.hosts[0].folder_id.as_deref(), Some("f1"));
}

#[test]
fn a_skipped_row_is_not_an_error_because_of_its_jump_host() {
    let saved = [host("h1", "App", "10.0.0.1")];
    let text = "label,address,jump\nApp,10.0.0.1,removed\nDb,10.0.0.2,App\n";
    let (p, plan) = plan(text, &options(), &saved, &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Skip, RowStatus::New]);
    assert_eq!(plan.hosts[0].jump_host_id.as_deref(), Some("h1"));
}

#[test]
fn a_jump_host_that_is_the_same_host_under_another_name_is_an_error() {
    let (p, _) = plan("label,address,jump\na,10.0.0.1,b\nb,10.0.0.1,\n", &options(), &[], &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Error, RowStatus::Skip]);

    let saved = [host("h1", "Bastion", "10.0.0.1")];
    let mut opts = options();
    opts.duplicates = DuplicatePolicy::Update;
    let (p, _) = plan("label,address,jump\nweb,10.0.0.1,Bastion\n", &opts, &saved, &[], &[]);
    assert_eq!(statuses(&p), vec![RowStatus::Error]);
}

#[test]
fn large_imports_with_jump_hosts_resolve() {
    let mut text = String::from("label,address,jump\ngate,10.0.0.1,\n");
    for i in 0..4998 {
        text.push_str(&format!("h{i},h{i}.example,gate\n"));
    }
    let (_, p) = plan(&text, &options(), &[], &[], &[]);
    assert_eq!(p.hosts.len(), 4999);
    // The jump host is already saved.
    let (_, p) = plan(&text, &options(), &[host("g", "gate", "10.0.0.1")], &[], &[]);
    assert_eq!(p.hosts.len(), 4998);
    assert!(p.hosts.iter().all(|h| h.jump_host_id.as_deref() == Some("g")));
}
