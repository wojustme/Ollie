//! Explicit, headless code generation. Never initializes the desktop engine or credentials.
use std::{
    any::TypeId,
    collections::{BTreeMap, HashSet},
    fs,
    path::Path,
};
use syn::{FnArg, GenericArgument, Item, PathArguments, ReturnType, Type};
use ts_rs::{Config, TypeVisitor, TS};
#[path = "bindings_fixtures.rs"]
mod fixtures;

struct Types {
    config: Config,
    seen: HashSet<TypeId>,
    declarations: BTreeMap<String, String>,
    aliases: BTreeMap<String, String>,
}

impl TypeVisitor for Types {
    fn visit<T: TS + ?Sized + 'static>(&mut self) {
        if !self.seen.insert(TypeId::of::<T>()) {
            return;
        }
        if T::output_path().is_some() {
            let name = T::ident(&self.config);
            let declaration = format!("export {}\n", T::decl(&self.config));
            if let Some(old) = self.declarations.insert(name.clone(), declaration.clone()) {
                assert_eq!(
                    old, declaration,
                    "two Rust DTOs export the same TypeScript name: {name}"
                );
            }
            self.aliases.insert(
                std::any::type_name::<T>()
                    .rsplit("::")
                    .next()
                    .unwrap()
                    .to_owned(),
                name,
            );
        }
        T::visit_dependencies(self);
    }
}

fn camel_case(name: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for c in name.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

fn argument(ty: &Type) -> Option<&Type> {
    let Type::Path(path) = ty else { return None };
    let PathArguments::AngleBracketed(args) = &path.path.segments.last()?.arguments else {
        return None;
    };
    args.args.iter().find_map(|arg| {
        if let GenericArgument::Type(ty) = arg {
            Some(ty)
        } else {
            None
        }
    })
}

fn ident(ty: &Type) -> String {
    match ty {
        Type::Path(path) => path.path.segments.last().unwrap().ident.to_string(),
        Type::Reference(reference) => ident(&reference.elem),
        _ => String::new(),
    }
}

fn typescript(ty: &Type, types: &Types) -> Result<String, String> {
    if let Type::Reference(reference) = ty {
        return typescript(&reference.elem, types);
    }
    if let Type::Tuple(tuple) = ty {
        return if tuple.elems.is_empty() {
            Ok("void".into())
        } else {
            Ok(format!(
                "[{}]",
                tuple
                    .elems
                    .iter()
                    .map(|t| typescript(t, types))
                    .collect::<Result<Vec<_>, _>>()?
                    .join(", ")
            ))
        };
    }
    let name = ident(ty);
    match name.as_str() {
        "String" | "str" | "PathBuf" => Ok("string".into()),
        "bool" => Ok("boolean".into()),
        "u8" | "u16" | "u32" | "u64" | "usize" | "i8" | "i16" | "i32" | "i64" | "isize" | "f32"
        | "f64" => Ok("number".into()),
        "Option" => Ok(format!(
            "{} | null",
            typescript(argument(ty).ok_or("Option without type")?, types)?
        )),
        "Vec" => Ok(format!(
            "Array<{}>",
            typescript(argument(ty).ok_or("Vec without type")?, types)?
        )),
        "Result" => typescript(argument(ty).ok_or("Result without type")?, types),
        "RemoteDirectories" => Ok("Directories".into()),
        _ if types.declarations.contains_key(&name) => Ok(name),
        _ => types
            .aliases
            .get(&name)
            .cloned()
            .ok_or_else(|| format!("Unregistered command DTO: {name}")),
    }
}

fn commands(root: &Path, types: &Types) -> Result<(String, serde_json::Value), String> {
    let mut methods = BTreeMap::new();
    for entry in fs::read_dir(root.join("src-tauri/src/commands")).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_none_or(|e| e != "rs") {
            continue;
        }
        let file = syn::parse_file(&fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        for item in file.items {
            let Item::Fn(function) = item else { continue };
            if !function.attrs.iter().any(|a| {
                a.path()
                    .segments
                    .iter()
                    .map(|s| s.ident.to_string())
                    .collect::<Vec<_>>()
                    == ["tauri", "command"]
            }) {
                continue;
            }
            let name = function.sig.ident.to_string();
            let mut args = Vec::new();
            let mut raw = false;
            for arg in &function.sig.inputs {
                let FnArg::Typed(arg) = arg else {
                    return Err(format!("unsupported receiver: {name}"));
                };
                let kind = ident(&arg.ty);
                if ["State", "WebviewWindow", "AppHandle", "Window"].contains(&kind.as_str()) {
                    continue;
                }
                if kind == "Request" {
                    raw = true;
                    continue;
                }
                let syn::Pat::Ident(param) = &*arg.pat else {
                    return Err(format!("unsupported argument: {name}"));
                };
                args.push((
                    camel_case(&param.ident.to_string()),
                    kind == "Option",
                    typescript(&arg.ty, types)?,
                ));
            }
            let output = match &function.sig.output {
                ReturnType::Default => "void".into(),
                ReturnType::Type(_, ty) => typescript(ty, types)?,
            };
            let params = if raw {
                "Uint8Array | ArrayBuffer".into()
            } else {
                format!(
                    "{{ {} }}",
                    args.iter()
                        .map(|(name, optional, ty)| format!(
                            "{name}{}: {ty};",
                            if *optional { "?" } else { "" }
                        ))
                        .collect::<Vec<_>>()
                        .join(" ")
                )
            };
            if methods
                .insert(name.clone(), (params, output, args, raw))
                .is_some()
            {
                return Err(format!("duplicate command: {name}"));
            }
        }
    }
    let args = methods
        .iter()
        .map(|(name, (args, ..))| format!("  {name}: {args};"))
        .collect::<Vec<_>>()
        .join("\n");
    let returns = methods
        .iter()
        .map(|(name, (_, result, ..))| format!("  {name}: {result};"))
        .collect::<Vec<_>>()
        .join("\n");
    let preview = methods
        .iter()
        .filter(|(_, (_, _, _, raw))| !raw)
        .map(|(name, (_, result, args, _))| {
            let parameters = args
                .iter()
                .enumerate()
                .map(|(index, (name, optional, ty))| {
                    let optional_tail =
                        *optional && args[index + 1..].iter().all(|(_, optional, _)| *optional);
                    format!(
                        "{name}{}: {ty}{}",
                        if optional_tail { "?" } else { "" },
                        if *optional && !optional_tail {
                            " | undefined"
                        } else {
                            ""
                        }
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("  {}({parameters}): Promise<{result}>;", camel_case(name))
        })
        .collect::<Vec<_>>()
        .join("\n");
    let metadata: BTreeMap<_, _> = methods.iter().map(|(name, (_, _, args, raw))| (name, serde_json::json!({
        "raw": raw, "args": args.iter().map(|(name, optional, _)| serde_json::json!({"name":name,"optional":optional})).collect::<Vec<_>>()
    }))).collect();
    Ok((format!("\nexport interface CommandArgs {{\n{args}\n}}\nexport interface CommandResults {{\n{returns}\n}}\nexport type CommandName = keyof CommandArgs;\nexport interface PreviewApi {{\n{preview}\n}}\n"),
        serde_json::to_value(metadata).unwrap()))
}

fn write_or_check(path: &Path, content: &str, check: bool) -> Result<(), String> {
    if check {
        if fs::read_to_string(path)
            .ok()
            .map(|text| text.replace("\r\n", "\n"))
            .as_deref()
            != Some(content)
        {
            return Err(format!(
                "{} is stale. Run pnpm generate:ipc.",
                path.display()
            ));
        }
    } else {
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(path, content).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn export(check: bool) -> Result<(), String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut types = Types {
        config: Config::new().with_large_int("number"),
        seen: HashSet::new(),
        declarations: BTreeMap::new(),
        aliases: BTreeMap::new(),
    };
    macro_rules! roots { ($($ty:ty),* $(,)?) => { $(types.visit::<$ty>();)* }; }
    // Only schema roots are listed; all fields/enums/dependencies come from Rust derives.
    roots!(
        ollie_core::BootstrapState,
        ollie_core::EngineEvent,
        ollie_core::IpcError,
        ollie_core::CreateProjectInput,
        ollie_core::UpdateProjectInput,
        ollie_core::CreateThreadInput,
        ollie_core::UpdateThreadInput,
        ollie_core::SendMessageInput,
        ollie_core::QueueMutation,
        ollie_core::CreateAccountInput,
        ollie_core::SshProbe,
        ollie_core::ApprovalDecision,
        ollie_core::LlmConfig,
        ollie_core::ChatgptResult,
        ollie_core::BuiltinUsage,
        ollie_core::OllieContextItem,
        ollie_core::ThreadTrajectoryPage,
        ollie_core::ThreadTrajectoryResponse,
        ollie_core::ThreadUsage,
        ollie_core::ChromeExtensionCheckReport,
        ollie_core::ComputerActivity,
        ollie_core::DesktopWindowInfo,
        ollie_core::ComputerDoctorStatus,
        ollie_core::BrowserDoctorStatus,
        ollie_core::WorktreeDiffResponse,
        ollie_core::LandingPreview,
        ollie_core::LandingRequest,
        ollie_core::LandWorktreeResult,
        ollie_core::SearchHit,
        ollie_core::PrototypeSummary,
        ollie_core::PrototypeRevision,
        ollie_core::PromotePrototypeResult,
        ollie_engine::DeletionEntry,
        ollie_engine::RemoteDirectories,
        ollie_engine::RecoveryTarget,
        ollie_engine::RecoveryPreview,
        ollie_engine::Rescue,
        ollie_workspace::GitBranchesInfo,
        ollie_workspace::GitPushResult,
        ollie_workspace::PullRequestResult,
        ollie_workspace::files::Listing,
        ollie_workspace::files::Preview,
        ollie_workspace::files::TextSearch,
        crate::commands::bootstrap::KeepAwakeStatus,
        crate::commands::agents::RefreshAgentModelsResponse,
        crate::commands::computer::EmergencyStopResult,
        crate::commands::computer::ClearScreenshotsResult,
        crate::commands::activity::TaskOverview,
        crate::commands::tasks::WorkbenchTask,
        crate::commands::tasks::TaskLog,
        crate::commands::tasks::ProjectCheck,
        crate::commands::terminal::TerminalInfo,
        crate::commands::terminal::TerminalData,
        ollie_control_protocol::RemoteControlStatus,
        ollie_control_protocol::RemoteControlSettings,
        ollie_control_protocol::PairingInvite,
        ollie_control_protocol::RemoteDeviceRecord,
        ollie_control_protocol::DeviceScope,
        ollie_control_protocol::DeviceCapabilities,
    );
    let (commands, metadata) = commands(root, &types)?;
    let mut source =
        "// Generated by pnpm generate:ipc from Rust DTOs and Tauri signatures. DO NOT EDIT.\n"
            .to_string();
    for declaration in types.declarations.values() {
        // ts-rs emits spaces before line breaks around field documentation.
        for line in declaration.lines() {
            source.push_str(line.trim_end());
            source.push('\n');
        }
    }
    source.push_str(&commands);
    write_or_check(&root.join("src/ipc/generated.ts"), &source, check)?;
    write_or_check(
        &root.join("src/ipc/command-manifest.json"),
        &(serde_json::to_string_pretty(&metadata).unwrap() + "\n"),
        check,
    )?;
    write_or_check(
        &root.join("src/ipc/fixtures.json"),
        &(serde_json::to_string_pretty(&fixtures::fixtures()).unwrap() + "\n"),
        check,
    )?;
    println!(
        "{} {} DTOs and {} command signatures",
        if check { "Checked" } else { "Generated" },
        types.declarations.len(),
        metadata.as_object().unwrap().len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_rejects_drift_without_rewriting_and_accepts_platform_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("contract.ts");
        fs::write(&path, "stale\n").unwrap();
        assert!(write_or_check(&path, "canonical\n", true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "stale\n");
        fs::write(&path, "canonical\r\n").unwrap();
        write_or_check(&path, "canonical\n", true).unwrap();
        write_or_check(&path, "updated\n", false).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "updated\n");
    }
}
