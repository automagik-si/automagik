//! `ae/2`: the small, immutable facts am writes while it runs a task (RFC 0055 (a)), one JSON
//! line each. This crate types the envelope and its fact types and says why a line is refused;
//! it does no I/O. The JSON Schema and the shared fixtures are `meter/schema/ae/v2/`.
//!
//! The envelope is `ae/1`'s with three changes: `schema` is `ae/2`, `launch` names the launch
//! (RFC 0021's key: `core`, `terminal`, `created_ms`) and `work` adds `task` beside `repo` and
//! `branch`. `ts` is the event's time in milliseconds, UTC. `idempotency_key` is the `id`, as in
//! `ae/1`.
//!
//! Additive by contract (RFC 0055, "Contracts introduced"): an unknown field anywhere is
//! ignored, and a well-formed type this crate does not know parses as [`Data::Other`] with its
//! `data` kept, so a newer writer's fact is never refused by an older reader. A removed or
//! retyped field is `ae/3`.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// The envelope's `schema`.
pub const SCHEMA: &str = "ae/2";

/// Every fact type this crate types, in RFC 0055 (a)'s order.
pub const TYPES: [&str; 9] = [
    "task.bound",
    "lease.claimed",
    "lease.renewed",
    "lease.released",
    "worker.started",
    "worker.ended",
    "gate.result",
    "monitor.blocked",
    "monitor.overridden",
];

/// A key whose value may be null but which must be present: serde would otherwise read a
/// missing `Option` as `None`, and a fact missing a field is refused.
fn nullable<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d)
}

/// Who vouches for a fact: `am` for what am observed itself, `agent` for what the worker
/// reports about its own run (`gate.result`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trust {
    Am,
    Agent,
}

/// A launch, keyed as RFC 0021 keys it in the workers ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Launch {
    pub core: String,
    pub terminal: String,
    pub created_ms: u64,
}

/// The actor, frozen at launch as the ledger's start row has it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Actor {
    #[serde(deserialize_with = "nullable")]
    pub bot: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub role: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub harness: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub machine: Option<String>,
}

/// What the fact is about: the repository, the branch and Genie's task id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Work {
    #[serde(deserialize_with = "nullable")]
    pub repo: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub branch: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub task: Option<String>,
}

/// `task.bound`: `am worker --task`, once the worker's terminal exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskBound {
    /// The issue number, or null.
    #[serde(deserialize_with = "nullable")]
    pub issue: Option<u64>,
    /// When the task was queued, in milliseconds, UTC.
    pub queued_ms: u64,
    /// The worker's role label, or null when it has none.
    #[serde(deserialize_with = "nullable")]
    pub role: Option<String>,
}

/// `lease.claimed`: the claim, after its `doc.set` succeeded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseClaimed {
    pub epoch: u64,
    pub expires_ms: u64,
    /// True when the same launch takes back its own released or expired lease.
    pub resume: bool,
    /// The launch stopped first, or null.
    #[serde(deserialize_with = "nullable")]
    pub fenced: Option<Launch>,
}

/// `lease.renewed`: the lease pass, after its `doc.set` succeeded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseRenewed {
    pub epoch: u64,
    pub expires_ms: u64,
    /// The holder's hc `turn` the renewal saw.
    pub turn: u64,
}

/// Why a lease was released.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseReason {
    Done,
    Blocked,
    RateLimited,
    SignIn,
    RestartThreshold,
    Ended,
    ByLead,
    FenceFailed,
}

/// `lease.released`: the release, after its `doc.set` succeeded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseReleased {
    pub epoch: u64,
    pub reason: ReleaseReason,
}

/// `worker.started`: `am worker`, beside its start row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerStarted {
    #[serde(deserialize_with = "nullable")]
    pub agent: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub model: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub template: Option<String>,
}

/// How a worker ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndHow {
    Done,
    Blocked,
    Replaced,
    Finished,
    Fenced,
}

/// A signal as hc gives it: a number or a name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Signal {
    Number(i64),
    Name(String),
}

/// `worker.ended`: the end row's writers and `am worker done`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerEnded {
    pub how: EndHow,
    #[serde(deserialize_with = "nullable")]
    pub exit_code: Option<i64>,
    #[serde(deserialize_with = "nullable")]
    pub signal: Option<Signal>,
    /// Whether the launch's restart threshold was reached, or null when it had none.
    #[serde(deserialize_with = "nullable")]
    pub restart_threshold: Option<bool>,
}

/// `gate.result`: `am gate record`, run by the worker after its gate (`trust: agent`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateResult {
    pub pass: bool,
    /// A keyed digest of the gate's command words.
    pub check: String,
    /// The commit tested.
    pub head: String,
    pub duration_ms: u64,
    /// The test count, or null.
    #[serde(deserialize_with = "nullable")]
    pub tests: Option<u64>,
}

/// `monitor.blocked` and `monitor.overridden`: a monitor outside the agent's sandbox refused a
/// worker's step, or saw it let through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Monitor {
    /// The monitor (open string; am's are `hc_guard`, `hc_kill`, `hc_proxy`).
    pub source: String,
    /// The source's id for the rule that matched.
    pub rule_id: String,
    /// The class of rule (open string).
    pub class: String,
    /// Who decided: the source for `blocked`, who let the step through for `overridden`.
    pub by: String,
    /// The method or verb name only; absent or null when the monitor did not record one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
}

/// A fact's `type` and `data`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Data {
    TaskBound(TaskBound),
    LeaseClaimed(LeaseClaimed),
    LeaseRenewed(LeaseRenewed),
    LeaseReleased(LeaseReleased),
    WorkerStarted(WorkerStarted),
    WorkerEnded(WorkerEnded),
    GateResult(GateResult),
    MonitorBlocked(Monitor),
    MonitorOverridden(Monitor),
    /// A well-formed type this crate does not know, kept as written.
    Other {
        kind: String,
        data: Map<String, Value>,
    },
}

fn typed<T: DeserializeOwned>(kind: &str, data: Value) -> Result<T, Refusal> {
    serde_json::from_value(data).map_err(|err| Refusal::Data {
        kind: kind.to_string(),
        reason: err.to_string(),
    })
}

fn value<T: Serialize>(data: &T) -> Value {
    serde_json::to_value(data).expect("fact data serializes to JSON")
}

impl Data {
    /// Reads `data` as the given type's.
    pub fn parse(kind: &str, data: Value) -> Result<Data, Refusal> {
        Ok(match kind {
            "task.bound" => Data::TaskBound(typed(kind, data)?),
            "lease.claimed" => Data::LeaseClaimed(typed(kind, data)?),
            "lease.renewed" => Data::LeaseRenewed(typed(kind, data)?),
            "lease.released" => Data::LeaseReleased(typed(kind, data)?),
            "worker.started" => Data::WorkerStarted(typed(kind, data)?),
            "worker.ended" => Data::WorkerEnded(typed(kind, data)?),
            "gate.result" => Data::GateResult(typed(kind, data)?),
            "monitor.blocked" => Data::MonitorBlocked(typed(kind, data)?),
            "monitor.overridden" => Data::MonitorOverridden(typed(kind, data)?),
            _ => match data {
                Value::Object(data) => Data::Other {
                    kind: kind.to_string(),
                    data,
                },
                _ => {
                    return Err(Refusal::Data {
                        kind: kind.to_string(),
                        reason: "data is not an object".to_string(),
                    });
                }
            },
        })
    }

    /// The fact's `type`.
    pub fn kind(&self) -> &str {
        match self {
            Data::TaskBound(_) => "task.bound",
            Data::LeaseClaimed(_) => "lease.claimed",
            Data::LeaseRenewed(_) => "lease.renewed",
            Data::LeaseReleased(_) => "lease.released",
            Data::WorkerStarted(_) => "worker.started",
            Data::WorkerEnded(_) => "worker.ended",
            Data::GateResult(_) => "gate.result",
            Data::MonitorBlocked(_) => "monitor.blocked",
            Data::MonitorOverridden(_) => "monitor.overridden",
            Data::Other { kind, .. } => kind,
        }
    }

    /// The `trust` a known type carries; `None` for [`Data::Other`].
    pub fn trust(&self) -> Option<Trust> {
        match self {
            Data::GateResult(_) => Some(Trust::Agent),
            Data::Other { .. } => None,
            _ => Some(Trust::Am),
        }
    }

    /// Whether the type is about one task, so `work.task` cannot be null.
    pub fn needs_task(&self) -> bool {
        matches!(
            self,
            Data::TaskBound(_)
                | Data::LeaseClaimed(_)
                | Data::LeaseRenewed(_)
                | Data::LeaseReleased(_)
        )
    }

    /// `data` as JSON.
    pub fn to_value(&self) -> Value {
        match self {
            Data::TaskBound(d) => value(d),
            Data::LeaseClaimed(d) => value(d),
            Data::LeaseRenewed(d) => value(d),
            Data::LeaseReleased(d) => value(d),
            Data::WorkerStarted(d) => value(d),
            Data::WorkerEnded(d) => value(d),
            Data::GateResult(d) => value(d),
            Data::MonitorBlocked(d) | Data::MonitorOverridden(d) => value(d),
            Data::Other { data, .. } => Value::Object(data.clone()),
        }
    }
}

/// The envelope as written, before its `data` is typed. Unknown fields are ignored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Envelope {
    pub schema: String,
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub ts: u64,
    pub launch: Launch,
    pub actor: Actor,
    pub work: Work,
    pub trust: Trust,
    pub data: Value,
    pub idempotency_key: String,
}

/// One `ae/2` fact. It serializes back to its envelope; deserializing it refuses what
/// [`parse`] refuses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Envelope", into = "Envelope")]
pub struct Fact {
    /// A hash of the fact's own identity, so a retried append makes the same id.
    pub id: String,
    /// The event's time, in milliseconds, UTC.
    pub ts: u64,
    pub launch: Launch,
    pub actor: Actor,
    pub work: Work,
    pub trust: Trust,
    pub data: Data,
}

impl Fact {
    /// The fact's `type`.
    pub fn kind(&self) -> &str {
        self.data.kind()
    }
}

/// Whether `kind` is a dotted lower-case type name: two or more parts, each a lower-case letter
/// then lower-case letters, digits or `_` (`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`).
pub fn is_type_name(kind: &str) -> bool {
    let mut parts = 0;
    for part in kind.split('.') {
        parts += 1;
        let mut bytes = part.bytes();
        if !bytes.next().is_some_and(|b| b.is_ascii_lowercase()) {
            return false;
        }
        if !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') {
            return false;
        }
    }
    parts >= 2
}

impl TryFrom<Envelope> for Fact {
    type Error = Refusal;

    fn try_from(e: Envelope) -> Result<Fact, Refusal> {
        if e.schema != SCHEMA {
            return Err(Refusal::Schema(e.schema));
        }
        if e.id.is_empty() {
            return Err(Refusal::Id);
        }
        if e.idempotency_key != e.id {
            return Err(Refusal::IdempotencyKey);
        }
        if !is_type_name(&e.kind) {
            return Err(Refusal::Type(e.kind));
        }
        let data = Data::parse(&e.kind, e.data)?;
        if let Some(trust) = data.trust()
            && trust != e.trust
        {
            return Err(Refusal::Trust {
                kind: e.kind,
                trust: e.trust,
            });
        }
        if data.needs_task() && e.work.task.is_none() {
            return Err(Refusal::Task { kind: e.kind });
        }
        Ok(Fact {
            id: e.id,
            ts: e.ts,
            launch: e.launch,
            actor: e.actor,
            work: e.work,
            trust: e.trust,
            data,
        })
    }
}

impl From<Fact> for Envelope {
    fn from(f: Fact) -> Envelope {
        Envelope {
            schema: SCHEMA.to_string(),
            kind: f.data.kind().to_string(),
            data: f.data.to_value(),
            idempotency_key: f.id.clone(),
            id: f.id,
            ts: f.ts,
            launch: f.launch,
            actor: f.actor,
            work: f.work,
            trust: f.trust,
        }
    }
}

/// Why a line is not an `ae/2` fact. [`Refusal::name`] is the name the fixtures use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Not JSON, or an envelope field is missing or has the wrong type.
    Envelope(String),
    /// `schema` is not `ae/2`.
    Schema(String),
    /// `id` is empty.
    Id,
    /// `idempotency_key` is not the `id`.
    IdempotencyKey,
    /// `type` is not a dotted lower-case name.
    Type(String),
    /// `trust` is not the one the type carries.
    Trust { kind: String, trust: Trust },
    /// A type about one task has a null `work.task`.
    Task { kind: String },
    /// `data` is missing a field the type requires, or a field has the wrong type or value.
    Data { kind: String, reason: String },
}

impl Refusal {
    /// The refusal's name: `envelope`, `schema`, `id`, `idempotency_key`, `type`, `trust`,
    /// `task` or `data`.
    pub fn name(&self) -> &'static str {
        match self {
            Refusal::Envelope(_) => "envelope",
            Refusal::Schema(_) => "schema",
            Refusal::Id => "id",
            Refusal::IdempotencyKey => "idempotency_key",
            Refusal::Type(_) => "type",
            Refusal::Trust { .. } => "trust",
            Refusal::Task { .. } => "task",
            Refusal::Data { .. } => "data",
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Refusal::Envelope(reason) => write!(f, "not an ae/2 envelope: {reason}"),
            Refusal::Schema(schema) => write!(f, "schema is {schema:?}, not {SCHEMA:?}"),
            Refusal::Id => f.write_str("id is empty"),
            Refusal::IdempotencyKey => f.write_str("idempotency_key is not the id"),
            Refusal::Type(kind) => write!(f, "type {kind:?} is not a dotted lower-case name"),
            Refusal::Trust { kind, trust } => write!(f, "{kind} does not carry trust {trust:?}"),
            Refusal::Task { kind } => write!(f, "{kind} needs a work.task"),
            Refusal::Data { kind, reason } => write!(f, "{kind} data: {reason}"),
        }
    }
}

impl std::error::Error for Refusal {}

/// Reads one line (one JSON document) as an `ae/2` fact.
pub fn parse(line: &str) -> Result<Fact, Refusal> {
    let envelope: Envelope =
        serde_json::from_str(line).map_err(|err| Refusal::Envelope(err.to_string()))?;
    Fact::try_from(envelope)
}

/// Reads a JSON value as an `ae/2` fact.
pub fn from_value(v: Value) -> Result<Fact, Refusal> {
    let envelope: Envelope =
        serde_json::from_value(v).map_err(|err| Refusal::Envelope(err.to_string()))?;
    Fact::try_from(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fact(kind: &str, trust: &str, data: Value) -> Value {
        json!({
            "schema": "ae/2", "id": "f1", "type": kind, "ts": 1,
            "launch": {"core": "c", "terminal": "t", "created_ms": 1},
            "actor": {"bot": null, "role": null, "harness": null, "machine": null},
            "work": {"repo": null, "branch": null, "task": "task-1"},
            "trust": trust, "data": data, "idempotency_key": "f1"
        })
    }

    #[test]
    fn a_missing_nullable_key_is_refused_but_null_is_read() {
        let ok = fact(
            "gate.result",
            "agent",
            json!({"pass": true, "check": "k", "head": "h",
            "duration_ms": 5, "tests": null}),
        );
        let f = from_value(ok.clone()).unwrap();
        assert_eq!(
            f.data,
            Data::GateResult(GateResult {
                pass: true,
                check: "k".into(),
                head: "h".into(),
                duration_ms: 5,
                tests: None
            })
        );
        let mut gone = ok;
        gone["data"].as_object_mut().unwrap().remove("tests");
        assert_eq!(from_value(gone).unwrap_err().name(), "data");
    }

    #[test]
    fn a_signal_is_a_number_or_a_name() {
        for (signal, want) in [
            (json!(15), Signal::Number(15)),
            (json!("SIGTERM"), Signal::Name("SIGTERM".into())),
        ] {
            let v = fact(
                "worker.ended",
                "am",
                json!({"how": "finished", "exit_code": null,
                "signal": signal, "restart_threshold": false}),
            );
            let Data::WorkerEnded(d) = from_value(v).unwrap().data else {
                panic!()
            };
            assert_eq!(d.signal, Some(want));
        }
    }

    #[test]
    fn the_step_is_optional_and_left_out_when_none() {
        let v = fact(
            "monitor.blocked",
            "am",
            json!({"source": "hc_proxy", "rule_id": "r",
            "class": "c", "by": "hc_proxy", "step": null}),
        );
        let f = from_value(v).unwrap();
        let back = serde_json::to_value(&f).unwrap();
        assert!(back["data"].get("step").is_none());
        assert_eq!(serde_json::from_value::<Fact>(back).unwrap(), f);
    }

    #[test]
    fn type_names_are_dotted_lower_case() {
        for ok in ["task.bound", "a.b.c", "x1.y_2"] {
            assert!(is_type_name(ok), "{ok}");
        }
        for bad in [
            "",
            "task",
            "Task.bound",
            "task.",
            ".bound",
            "task..bound",
            "1a.b",
            "a.b-c",
        ] {
            assert!(!is_type_name(bad), "{bad}");
        }
        for kind in TYPES {
            assert!(is_type_name(kind), "{kind}");
        }
    }

    #[test]
    fn deserializing_a_fact_refuses_as_parse_does() {
        let err = serde_json::from_value::<Fact>(fact(
            "lease.renewed",
            "agent",
            json!({"epoch": 1, "expires_ms": 2, "turn": 3}),
        ))
        .unwrap_err();
        assert!(err.to_string().contains("does not carry trust"), "{err}");
    }
}
