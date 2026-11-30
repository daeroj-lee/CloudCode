use crate::execution::Result;
use cloudcode_core::{Store, Uuid};
use serde_json::{json, Value};
fn records(store: &Store, workspace: Uuid) -> Result<Vec<Value>> {
    if !store
        .snapshot()
        .map_err(|_| "Profile unavailable.")?
        .workspaces
        .iter()
        .any(|w| w.id == workspace)
    {
        return Err("Choose an existing workspace.".into());
    }
    let path = store.root().join("recovered-tasks.json");
    if !path.exists() {
        return Ok(vec![]);
    }
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| "Recovered tasks unavailable.")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 4 * 1024 * 1024
    {
        return Err("Unsafe or oversized recovered task archive.".into());
    }
    let data: Vec<Value> =
        serde_json::from_slice(&std::fs::read(path).map_err(|_| "Cannot read recovered tasks.")?)
            .map_err(|_| "Invalid recovered task archive; original retained.")?;
    if data.len() > 1000 {
        return Err("Recovered task archive exceeds its record limit.".into());
    }
    for r in &data {
        Uuid::parse_str(r["id"].as_str().ok_or("Invalid recovered task identity.")?)
            .map_err(|_| "Invalid recovered task identity.")?;
        if !r["workspaceId"].is_null() {
            Uuid::parse_str(
                r["workspaceId"]
                    .as_str()
                    .ok_or("Invalid recovered workspace.")?,
            )
            .map_err(|_| "Invalid recovered workspace.")?;
        }
    }
    Ok(data
        .into_iter()
        .filter(|r| {
            r["workspaceId"].is_null()
                || r["workspaceId"].as_str() == Some(workspace.to_string().as_str())
        })
        .collect())
}
pub fn list(store: &Store, workspace: Uuid, offset: usize) -> Result<Value> {
    let values = records(store, workspace)?;
    if offset > values.len() {
        return Err("Recovered task page changed; refresh.")?;
    }
    let items:Vec<_>=values.iter().skip(offset).take(20).map(|r|json!({"id":r["id"],"workspaceId":r["workspaceId"],"title":r["evidence"]["title"].as_str().or(r["evidence"]["branch"].as_str()).unwrap_or("Recovered legacy task"),"state":"Requires review"})).collect();
    Ok(json!({"items":items,"total":values.len(),"offset":offset}))
}
pub fn get(store: &Store, workspace: Uuid, id: Uuid) -> Result<Value> {
    records(store, workspace)?
        .into_iter()
        .find(|r| r["id"].as_str() == Some(id.to_string().as_str()))
        .ok_or("Recovered task belongs to another workspace or no longer exists.".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovered_records_are_read_only_scoped_and_paged() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let w = store.add_workspace(folder).unwrap();
        let other = Uuid::new_v4();
        let id = Uuid::new_v4();
        let file = store.root().join("recovered-tasks.json");
        let records = json!([{"id":id,"workspaceId":w.id,"evidence":{"branch":"existing"}},{"id":Uuid::new_v4(),"workspaceId":other,"evidence":{}}]);
        std::fs::write(&file, records.to_string()).unwrap();
        let before = std::fs::read(&file).unwrap();
        assert_eq!(list(&store, w.id, 0).unwrap()["total"], 1);
        assert_eq!(
            get(&store, w.id, id).unwrap()["evidence"]["branch"],
            "existing"
        );
        assert!(get(&store, other, id).is_err());
        assert_eq!(before, std::fs::read(file).unwrap());
    }
}
