use crate::execution::Result;
use base64::{engine::general_purpose::STANDARD, Engine};
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::Path};
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Upload {
    pub name: String,
    pub data: String,
}
fn validate(upload: &Upload) -> Result<()> {
    if upload.name.is_empty()
        || upload.name.len() > 320
        || upload.name.chars().any(char::is_control)
        || upload.data.len() > 700000
    {
        return Err("Image attachment exceeds its size/name limits.".into());
    }
    let bytes = STANDARD
        .decode(&upload.data)
        .map_err(|_| "Invalid image encoding.")?;
    if bytes.len() > 512 * 1024
        || !bytes.starts_with(&[255, 216, 255])
        || !bytes.ends_with(&[255, 217])
    {
        return Err("Attach a JPEG image of at most 512 KiB after resizing.".into());
    }
    Ok(())
}
pub fn save(root: &Path, workspace: Uuid, images: Vec<Upload>) -> Result<Vec<Value>> {
    if images.len() > 2 {
        return Err("Attach at most two images.".into());
    }
    for image in &images {
        validate(image)?;
    }
    let dir = root.join("image-attachments").join(workspace.to_string());
    if images.is_empty() {
        return Ok(vec![]);
    }
    fs::create_dir_all(&dir).map_err(|_| "Cannot create workspace image storage.")?;
    if fs::read_dir(&dir)
        .map_err(|_| "Cannot inspect image storage.")?
        .count()
        + images.len()
        > 256
    {
        return Err("Workspace image storage limit reached; saved images were preserved.".into());
    }
    let mut refs = vec![];
    for image in images {
        let id = Uuid::new_v4();
        let path = dir.join(format!("{id}.json"));
        let bytes = serde_json::to_vec(&image).map_err(|_| "Cannot encode image.")?;
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| "Cannot save selected image.")?;
        file.write_all(&bytes)
            .map_err(|_| "Cannot save selected image.")?;
        refs.push(json!({"id":id,"workspaceId":workspace,"name":image.name,"mime":"image/jpeg"}));
    }
    Ok(refs)
}
pub fn wire(root: &Path, messages: &[Value], kind: &str) -> Result<Vec<Value>> {
    let mut result = messages.to_vec();
    let mut count = 0;
    for message in &mut result {
        let refs = message
            .get("imageAttachments")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if refs.is_empty() {
            continue;
        }
        if !["ollama", "compatible"].contains(&kind) {
            return Err("This CLI provider cannot carry image attachments. Choose an image-capable Ollama or compatible model.".into());
        }
        let text = message["content"]
            .as_str()
            .ok_or("Invalid image message text.")?
            .to_owned();
        let mut parts = vec![json!({"type":"text","text":text})];
        let mut images = vec![];
        for reference in refs {
            count += 1;
            if count > 8 {
                return Err("Image context exceeds eight images; start a new chat.".into());
            }
            let id = Uuid::parse_str(reference["id"].as_str().ok_or("Missing image ID.")?)
                .map_err(|_| "Invalid image ID.")?;
            let workspace = Uuid::parse_str(
                reference["workspaceId"]
                    .as_str()
                    .ok_or("Missing image workspace.")?,
            )
            .map_err(|_| "Invalid image workspace.")?;
            let path = root
                .join("image-attachments")
                .join(workspace.to_string())
                .join(format!("{id}.json"));
            let metadata = fs::symlink_metadata(&path)
                .map_err(|_| "Saved image unavailable; reattach it before resuming.")?;
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 710000 {
                return Err("Unsafe saved image.".into());
            }
            let upload: Upload =
                serde_json::from_slice(&fs::read(path).map_err(|_| "Cannot read saved image.")?)
                    .map_err(|_| "Saved image metadata invalid.")?;
            validate(&upload)?;
            if kind == "ollama" {
                images.push(json!(upload.data));
            } else {
                parts.push(json!({"type":"image_url","image_url":{"url":format!("data:image/jpeg;base64,{}",upload.data)}}));
            }
        }
        message
            .as_object_mut()
            .ok_or("Invalid image message.")?
            .remove("imageAttachments");
        if kind == "ollama" {
            message["images"] = json!(images);
        } else {
            message["content"] = json!(parts);
        }
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn references_survive_restart_without_base64_in_history_and_map_both_protocols() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = Uuid::new_v4();
        let data = STANDARD.encode([255, 216, 255, 0, 255, 217]);
        let refs = save(
            tmp.path(),
            workspace,
            vec![Upload {
                name: "fixture.jpg".into(),
                data: data.clone(),
            }],
        )
        .unwrap();
        let messages = vec![json!({"role":"user","content":"Inspect","imageAttachments":refs})];
        assert!(!serde_json::to_string(&messages).unwrap().contains(&data));
        let ollama = wire(tmp.path(), &messages, "ollama").unwrap();
        assert_eq!(ollama[0]["images"][0], data);
        let compatible = wire(tmp.path(), &messages, "compatible").unwrap();
        assert_eq!(compatible[0]["content"][1]["type"], "image_url");
        assert!(wire(tmp.path(), &messages, "codex").is_err());
    }
    #[test]
    fn malformed_oversized_and_forged_refs_are_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(save(
            tmp.path(),
            Uuid::new_v4(),
            vec![Upload {
                name: "bad".into(),
                data: "not base64".into()
            }]
        )
        .is_err());
        assert!(wire(tmp.path(),&[json!({"role":"user","content":"x","imageAttachments":[{"id":"../escape","workspaceId":Uuid::new_v4()}]})],"compatible").is_err());
    }
}
