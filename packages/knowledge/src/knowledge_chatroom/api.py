# Generated from packages/contracts/openapi/storage.yaml by datamodel-codegen.
# Don't edit: change the spec, then run `uv run datamodel-codegen` in packages/knowledge.

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

type WorkspaceRole = Literal["owner", "admin", "member"]


type WorkspaceStatus = Literal["active", "archived"]


class Workspace(BaseModel):
    id: str
    """
    The immutable id that selectors and tokens carry.
    """
    slug: str
    """
    For page URLs (/w/<slug>/); it can change.
    """
    name: str
    role: WorkspaceRole
    status: WorkspaceStatus


class LoginSession(BaseModel):
    id: UUID
    expiresAt: AwareDatetime


class ExchangedToken(BaseModel):
    outcome: Literal[
        "ISSUED",
        "REAUTH_REQUIRED",
        "PERMISSION_DENIED",
        "RUN_EXPIRED",
        "TOKEN_SERVICE_UNAVAILABLE",
        "NOT_CONFIGURED",
    ]
    """
    - `ISSUED`: accessToken and expiresAt are set.
    - `REAUTH_REQUIRED`: the user must sign in again. Their sign-in or the provider's session has
      ended, or no refresh token of the provider's is kept for it (any more).
    - `PERMISSION_DENIED`: the provider gives this user no token for this server, or not with its scopes.
    - `RUN_EXPIRED`: the run's storage token has expired. Only a new run gets tokens.
    - `TOKEN_SERVICE_UNAVAILABLE`: the provider can't be reached or the database didn't answer, or the provider
      refused this deployment's settings (the server's log says which). Asking again may work.
    - `NOT_CONFIGURED`: MCP_SERVERS has no server of this name with `tokenExchange`.

    """
    accessToken: str | None = None
    """
    The provider's access token, issued for this server: its Authorization bearer.
    """
    expiresAt: AwareDatetime | None = None
    """
    Start no request with it after this: the first of the token's own expiry, the run's storage token's and the sign-in's.
    """


class ToolRefused(BaseModel):
    error: str
    outcome: (
        Literal["REAUTH_REQUIRED", "PERMISSION_DENIED", "TOKEN_SERVICE_UNAVAILABLE"]
        | None
    ) = None
    """
    For a server with `tokenExchange`: why there is no access token for it (see `ExchangedToken`).
    """


class EndedSessions(BaseModel):
    ended: int
    """
    How many sign-ins ended.
    """


class MemberRemovalGroup(BaseModel):
    id: str
    name: str


class MemberRemovalExperiment(BaseModel):
    id: str
    title: str
    nodeId: str | None


class AlreadyMember(BaseModel):
    error: str
    role: WorkspaceRole


class PlatformWorkspaceCreator(BaseModel):
    id: str
    name: str | None


type ReportKind = Literal["problem", "idea"]


type ReportStatus = Literal["new", "planned", "fixed", "closed"]


class ReportDetails(BaseModel):
    """
    What the app adds to a report. It names no file, node or Experiment, which the
    report's readers may have no access to: only which kind of screen it was.

    """

    version: Annotated[str, Field(max_length=400)]
    """
    The app's version.
    """
    screen: Literal[
        "files", "search", "knowledge", "experiments", "plugins", "memory", "other"
    ]
    """
    Which view the explorer showed; `other` for a page outside the workspace.
    """
    place: Literal["workspace", "node", "experiment"]
    """
    Whether that was the workspace's own files, a knowledge node or an Experiment.
    """
    browser: Annotated[str, Field(max_length=400)]
    """
    The browser's user agent.
    """
    language: Annotated[str, Field(max_length=400)]
    """
    The language the app is shown in.
    """
    run: Annotated[
        str | None, Field(pattern="^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$")
    ] = None
    """
    For a report about a chat reply, the id of the run that failed, to find it in the
    servers' logs. It gives no way to open the chat.

    """
    error: Annotated[str | None, Field(max_length=400)] = None
    """
    For a report from the crash page, the kind of error and where in the app's code it
    happened, without its message, which may quote content.

    """


class ReportChat(BaseModel):
    """
    The question and the final answer of the chat turn a report is about, as its sender saw
    them before sending. Nothing else of the chat: no step, tool result or working note.

    """

    question: Annotated[str, Field(max_length=20000)]
    answer: Annotated[str, Field(max_length=20000)]
    """
    Empty when the turn ended without one.
    """


class NewReportScreenshot(BaseModel):
    data: Annotated[str, Field(json_schema_extra={"contentEncoding": "base64"})]
    """
    A PNG
    """


class ReportScreenshot(BaseModel):
    id: str
    mime: Literal["image/png", "image/jpeg", "image/webp"]
    size: int


class PlatformReportWorkspace(BaseModel):
    id: str
    name: str


class PlatformReportChange(BaseModel):
    """
    At least one of status, fixedVersion and note.
    """

    revision: int
    """
    The one the admin saw.
    """
    status: ReportStatus | None = None
    fixedVersion: Annotated[str | None, Field(max_length=50)] = None
    note: Annotated[str | None, Field(max_length=5000)] = None


class PlatformStanding(BaseModel):
    admin: bool
    """
    Named in PLATFORM_ADMINS, added by such an admin, or the local user without login.
    """
    newReports: int | None
    """
    How many reports are new; null for anyone but an admin.
    """
    managesAdmins: bool
    """
    Whether they add and remove admins: only those PLATFORM_ADMINS names, with login.
    """


class PlatformPerson(BaseModel):
    id: str
    name: str | None
    email: str | None


class LoggedAnnouncement(BaseModel):
    id: str
    text: str
    """
    What it said when this was recorded.
    """


type AnnouncementKind = Literal["info", "maintenance"]


class AnnouncementContent(BaseModel):
    """
    What an admin writes.
    """

    kind: AnnouncementKind
    text: str
    """
    Plain text on one line, at most 300 characters.
    """
    link: str | None = None
    """
    An https address to read more at, without a user name.
    """
    startsAt: AwareDatetime | None = None
    """
    When the maintenance starts, with its time zone; only for maintenance, which needs it.
    """
    endsAt: AwareDatetime | None = None
    """
    When the maintenance ends, after startsAt.
    """
    showUntil: AwareDatetime
    """
    When it stops showing by itself: a time to come.
    """


class AnnouncementEdit(AnnouncementContent):
    """
    An edit.
    """

    revision: int
    showAgain: bool | None = False
    """
    Show it again to the people who closed it.
    """


class AnnouncementEnd(BaseModel):
    revision: int
    end: Literal[True]


class NotificationWorkspace(BaseModel):
    id: str
    slug: str
    name: str


class NotificationChat(BaseModel):
    """
    A chat shared with the user, by the id `GET /shared-chats/{id}` takes.
    """

    id: str
    title: str | None


class SeenNotification(BaseModel):
    id: UUID
    revision: Annotated[int, Field(ge=1)]


class UnreadNotifications(BaseModel):
    unread: Annotated[int, Field(ge=0)]


class CreatedBy(BaseModel):
    """
    Who published it; null once their account is gone.
    """

    id: str
    name: str | None


class Error(BaseModel):
    error: str
    exists: Literal[True] | None = None
    """
    The path already has a file.
    """
    changed: Literal[True] | None = None
    """
    What the request named as seen (If-Match, or an accept's sha256 and base) is another version now.
    """
    sha256: str | None = None
    """
    With `changed` on a file write or a conclusion, the file's version now; null when it is gone.
    """
    running: Annotated[int | None, Field(ge=1)] = None
    """
    On a 409 starting a run: the number of the run that is running.
    """
    gone: Literal[True] | None = None
    """
    On a 409 changing a comment
    """
    openProposal: str | None = None
    """
    On a 409 proposing a conclusion: your open proposal for that file, which it would replace.
    """
    reason: (
        Literal[
            "invalid",
            "key-revoked",
            "pipeline-revoked",
            "key-expired",
            "owner-left",
            "workspace-archived",
        ]
        | None
    ) = None
    """
    On a 401 for a pipeline key: why it can't act now. owner-left lasts until an Owner
    or Admin hands the pipeline over; workspace-archived until the workspace is
    restored, and nothing else resumes it.

    """


class IdOnly(BaseModel):
    id: str


type Timestamp = AwareDatetime
"""
ISO 8601, UTC.
"""


type AuthorType = Literal["user", "agent", "pipeline"]


type FileKind = Literal["note", "skill", "upload", "artifact"]
"""
From the path's top folder (packages/contracts/src/files.ts KIND_FOLDERS).
"""


type Role = Literal["viewer", "editor", "owner"]


type RoleOrNull = Role | None


class FileInfo(BaseModel):
    path: str
    kind: FileKind
    mime: str
    size: Annotated[int, Field(ge=0)]
    sha256: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    updatedAt: Timestamp
    author: AuthorType


class FileList(BaseModel):
    files: list[FileInfo]


class FileVersion(BaseModel):
    id: str
    sha256: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    size: Annotated[int, Field(ge=0)]
    mime: str
    author: AuthorType
    authorId: str | None
    createdAt: Timestamp


class VersionList(BaseModel):
    versions: list[FileVersion]


class FileEvent(BaseModel):
    op: Literal["write", "delete"]
    node: str | None
    experiment: str | None = None
    path: str
    sha256: Annotated[str | None, Field(pattern="^[a-f0-9]{64}$")] = None
    author: AuthorType | None = None


class NodeEvent(BaseModel):
    op: Literal["node"]
    change: Literal["create", "rename", "delete", "restrict", "unrestrict", "takeover"]
    id: str
    left: list[str] | None = None
    """
    On restrict, the users who just lost access. They hear this change even though they can't see the node any more, so it closes for them.
    """


class ExperimentEvent(BaseModel):
    op: Literal["experiment"]
    change: Literal["create", "update", "status", "delete", "restore"]
    id: str
    node: str | None
    """
    null for an experiment at the workspace root.
    """
    left: list[str] | None = None
    """
    Users who just stopped working on it (a collaborator removed or leaving, a previous maintainer not kept on). They hear this change even when they can't see the experiment any more, so an open draft closes for them.
    """


class ProposalEvent(BaseModel):
    op: Literal["proposal"]
    change: Literal["create", "update", "accepted", "rejected", "withdrawn"]
    id: str
    node: str | None
    path: str
    author: AuthorType
    authorId: str


class RunEvent(BaseModel):
    """
    A run changed; its experiment's update event follows. Heard by whoever can see the experiment.
    """

    op: Literal["run"]
    change: Literal["create", "finish", "update", "archive", "delete", "restore"]
    id: str
    experiment: str
    node: str | None
    """
    The experiment's node; null at the workspace root.
    """


class CommentEvent(BaseModel):
    """
    A comment was added, changed (edited, resolved, reopened) or deleted or removed. Heard by whoever can see the experiment.
    """

    op: Literal["comment"]
    change: Literal["create", "update", "delete"]
    id: str
    experiment: str
    node: str | None
    """
    The experiment's node; null at the workspace root.
    """


class AnnouncementEvent(BaseModel):
    """
    Announcements changed, or the user closed one in another tab or browser: ask `GET /announcements` again. Heard in every workspace; never by storage tokens or pipelines.
    """

    op: Literal["announcement"]


class NotificationEvent(BaseModel):
    """
    The user's notifications changed: ask `GET /notifications` again. Heard only by the person they are for, in every workspace; never by storage tokens or pipelines.
    """

    op: Literal["notification"]


type WorkspaceEvent = FileEvent | NodeEvent | ExperimentEvent | RunEvent | ProposalEvent | CommentEvent | AnnouncementEvent | NotificationEvent
"""
One change on the /files?watch stream.
"""


class NodeType(BaseModel):
    name: str
    """
    A level of the tree, such as tech (depth 1) or process (depth 4).
    """
    depth: Annotated[int, Field(ge=1)]


class KnowledgeNode(BaseModel):
    id: UUID
    parentId: str | None
    type: str
    depth: Annotated[int, Field(ge=1)]
    name: str
    fileCount: Annotated[int, Field(ge=0)]
    """
    Live files attached directly to this node.
    """
    updatedAt: Timestamp
    restricted: bool
    """
    Grants above it don't reach it (docs/specs/restricted-knowledge.md). Owners and Admins see restricted nodes they can't open, with role null and no files.
    """


class NamedNode(BaseModel):
    id: str
    name: str


class Result(BaseModel):
    rank: int
    name: str
    nodeId: str | None


class Similarity(BaseModel):
    labels: list[str]
    mock: bool
    status: Literal["idle", "queued", "running", "completed", "failed"]
    updatedAt: str | None
    results: list[Result]


type ExperimentStatus = Literal["draft", "shared", "archived"]
"""
Who sees it. A draft only its maintainer and collaborators; shared or archived everyone who can view its node.
"""


type ExperimentState = Literal["ready", "running", "done", "failed"]
"""
How far a run got.
"""


class ExperimentInput(BaseModel):
    title: Annotated[str | None, Field(max_length=200)] = None
    hypothesis: str | None = None
    params: dict[str, Any] | None = None
    results: dict[str, Any] | None = None
    status: ExperimentStatus | None = None
    state: ExperimentState | None = None


class File(BaseModel):
    path: str
    """
    Relative to the folder
    """
    size: Annotated[int, Field(ge=0)]


class Restricted(BaseModel):
    """
    The restricted node the folder is in, when the destination is outside it.
    """

    id: str
    name: str
    fullAccess: bool
    """
    Whether you have Full access there
    """


type RunState = Literal["running", "done", "failed"]


type RunRecordTaken = Literal["finish", "migration"] | None
"""
When the file record was taken: at finish, or at migration for a run that finished before runs had records; null while it runs.
"""


class RunFile(BaseModel):
    path: str
    version: str
    """
    The file version it recorded.
    """
    sha256: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    size: Annotated[int, Field(ge=0)]


class RunExperiment(BaseModel):
    """
    The experiment a compared run belongs to.
    """

    id: str
    title: str
    nodeId: str | None


class Skill(BaseModel):
    name: str
    source: str | None = None
    version: float | None = None
    sha256: str | None = None


class CallerProvenance(BaseModel):
    """
    At most 16 KiB of JSON. startedBy, startedAt, finishedAt, inputs, rerunOf, files, reads and execution are the server's and are dropped; other keys are kept as given.
    """

    model_config = ConfigDict(
        extra="allow",
    )
    chat: str | None = None
    model: str | None = None
    skill: Skill | None = None
    tools: dict[str, Any] | None = None
    """
    Each tool's version, by name.
    """


class ExecutionIdentity(BaseModel):
    """
    user: the person; agent: Claude, `via` remote or mcp:<name>; pipeline: its id, name, and key's id and hint.
    """

    kind: Literal["user", "agent", "pipeline"]
    via: str | None = None
    id: str | None = None
    name: str | None = None
    key: str | None = None
    hint: str | None = None


type PipelineOperation = Literal["read", "write", "runs", "upload"]


class PipelinePlace1(BaseModel):
    """
    A node (with its subtree) or an Experiment (with its Runs).
    """

    model_config = ConfigDict(
        extra="forbid",
    )
    node: str


class PipelinePlace2(BaseModel):
    """
    A node (with its subtree) or an Experiment (with its Runs).
    """

    model_config = ConfigDict(
        extra="forbid",
    )
    experiment: str


type PipelinePlace = PipelinePlace1 | PipelinePlace2
"""
A node (with its subtree) or an Experiment (with its Runs).
"""


class PipelineKey(BaseModel):
    id: str
    hint: str
    """
    The key's last 4 characters.
    """
    createdAt: Timestamp
    expiresAt: Timestamp
    lastUsedAt: Timestamp | None
    """
    Written at most once a minute.
    """
    revokedAt: Timestamp | None
    status: Literal["active", "expired", "revoked"]


class NewPipelineKey(PipelineKey):
    """
    A key as it is made. Its `secret` is in this answer only.
    """

    secret: Annotated[str, Field(pattern="^kcp_[A-Za-z0-9_-]{43}$")]


class Collaborator(BaseModel):
    id: str
    name: str | None


class ExperimentUploadMeta(ExperimentInput):
    """
    The `meta` part of an experiment upload, as JSON.
    """

    id: UUID
    """
    The new experiment's id.
    """
    path: str | list[str | None]
    """
    A node name for every level, top level first; empty (or null) for `None`.
    """
    title: Annotated[str, Field(max_length=200)]


class RunInputSource(BaseModel):
    path: str
    node: str | None = None
    """
    Its knowledge node; null or left out for the workspace root.
    """
    experiment: str | None = None
    """
    Its experiment
    """
    as_: Annotated[str | None, Field(alias="as")] = None
    """
    Its name under inputs/; its own file name by default.
    """


class SearchHit(BaseModel):
    path: str
    kind: FileKind
    mime: str
    node: str | None
    """
    null at the root or in an experiment.
    """
    experiment: str | None
    where: list[str]
    """
    Node names from the top down to the file's node.
    """
    experimentTitle: str | None
    snippet: str
    """
    The passage that matched; "" when only the path did.
    """
    match: Literal["words", "meaning"]
    """
    words: its text or path has the words; meaning: only a passage close in meaning.
    """
    updatedAt: Timestamp
    author: AuthorType


type ProposalStatus = Literal["open", "accepted", "rejected", "withdrawn"]


class Proposal(BaseModel):
    id: str
    node: str | None
    """
    The node whose file it changes; null for the workspace root.
    """
    path: str
    sha256: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    size: Annotated[int, Field(ge=0)]
    mime: str
    author: AuthorType
    authorId: str
    """
    The user
    """
    authorName: str | None
    experiment: str | None
    """
    The experiment it was promoted from.
    """
    experimentTitle: str | None
    note: str
    status: ProposalStatus
    decidedByName: str | None
    decidedAt: Timestamp | None
    createdAt: Timestamp
    updatedAt: Timestamp
    isNew: bool
    """
    No live file at the path yet; accepting creates it.
    """
    fileChanged: bool
    """
    The file changed after this was proposed.
    """
    mine: bool
    """
    Whether the asking user proposed it (and may withdraw it).
    """
    canDecide: bool
    """
    Whether the asking user may accept or reject it.
    """
    commentId: str | None
    """
    The discussion thread a conclusion was proposed from.
    """


class ProposalList(BaseModel):
    proposals: list[Proposal]


class Promotable(BaseModel):
    path: str
    change: Literal["new", "changed"]
    """
    new: the node has no file there; changed: the node's differs.
    """
    size: Annotated[int, Field(ge=0)]
    mime: str
    proposal: str | None
    """
    This experiment's open proposal with exactly these bytes.
    """


class CommentPerson(BaseModel):
    id: str
    name: str | None
    member: bool
    """
    Still a member of the workspace.
    """


class Comment(BaseModel):
    """
    A comment on an experiment (docs/specs/discussion.md). Not part of any run's record.
    """

    id: str
    experimentId: str
    runId: str | None
    """
    The run it is about; null for the whole experiment.
    """
    runNumber: int | None
    threadId: str | None
    """
    The thread's first comment
    """
    author: CommentPerson | None
    body: str | None
    """
    Its text; null once deleted or removed.
    """
    createdAt: Timestamp
    editedAt: Timestamp | None
    deleted: bool
    """
    Its author deleted it.
    """
    removedBy: CommentPerson | None
    """
    Who removed it (the maintainer, an Owner or an Admin); null unless removed.
    """
    removedAt: Timestamp | None
    resolvedAt: Timestamp | None
    """
    On a thread's first comment, when the thread was resolved.
    """
    resolvedBy: CommentPerson | None


class ShownComment(Comment):
    """
    A comment, with what the asking user may do with it.
    """

    mine: bool
    canEdit: bool
    canDelete: bool
    """
    Delete it as its author.
    """
    canRemove: bool
    """
    Remove someone else's
    """


class Conclusion(BaseModel):
    id: str
    node: str | None
    path: str
    status: ProposalStatus


class CommentThread(ShownComment):
    """
    A thread's first comment, with its replies and what the asking user may do with the thread.
    """

    replies: list[ShownComment]
    canReply: bool
    canResolve: bool
    canReopen: bool
    canConclude: bool
    """
    Propose its conclusion to the node.
    """
    conclusions: list[Conclusion]
    """
    Proposals made from this thread, open or decided.
    """


class Discussion(BaseModel):
    experimentId: str
    open: bool
    """
    False while the experiment is archived.
    """
    canComment: bool
    threads: list[CommentThread]


class CommentVersion(BaseModel):
    body: str
    createdAt: Timestamp


class ChatSummary(BaseModel):
    id: str
    name: str | None
    agentId: str
    archived: bool
    createdAt: Timestamp
    updatedAt: Timestamp
    lastRunAt: Timestamp | None
    shared: bool
    """
    Whether the user shares a copy of it (GET /chats/{id}/share).
    """


class ChatSharePerson(BaseModel):
    id: str
    name: str | None


class ChatShareGroup(BaseModel):
    id: str
    name: str


class SharedChat(BaseModel):
    id: str
    title: str | None
    updatedAt: Timestamp
    """
    When the copy was last made.
    """
    owner: ChatSharePerson


class SharedChatQuestion(BaseModel):
    role: Literal["user"]
    text: str
    attachments: int
    """
    How many files were attached. The files aren't shared.
    """


class SharedChatAnswer(BaseModel):
    role: Literal["assistant"]
    text: str
    """
    Empty for a turn that ended without an answer.
    """
    steps: list[str]
    """
    The names of the tools Claude used in the turn, in order.
    """


class ChatRunMetadata(BaseModel):
    lastRunId: str | None
    messageIds: list[str]


class ChatRun(BaseModel):
    runId: str
    parentRunId: str | None
    events: list[Any]
    """
    The run's AG-UI events, compacted.
    """
    createdAt: Timestamp


class User(BaseModel):
    id: str
    subject: str
    email: str | None
    name: str | None


class UserSummary(BaseModel):
    """
    A member as others in the workspace see them.
    """

    id: str
    name: str | None
    email: str | None = None
    """
    Only in answers to the workspace's Owners and Admins.
    """


class Person1(User):
    createdAt: Timestamp
    lastSeenAt: Timestamp | None
    role: RoleOrNull
    """
    Their own grant on the whole workspace, if any.
    """
    grantId: str | None
    effectiveRole: RoleOrNull
    """
    Their best workspace role, groups included.
    """
    groupIds: list[str]


class Group1(BaseModel):
    id: str
    parentId: str | None
    name: str
    memberIds: list[str]
    """
    Direct members; members of sub-groups are listed on those groups.
    """


class Grant(BaseModel):
    id: str
    nodeId: str | None
    """
    null for the whole workspace.
    """
    principalType: Literal["user", "group"]
    principalId: str
    role: Role
    createdAt: Timestamp


class AuditEntry(BaseModel):
    id: str
    actorType: Literal["user", "agent", "pipeline"]
    """
    A pipeline's entries name it and its key in `target` (pipeline, key).
    """
    actorId: str | None
    action: str
    """
    Such as node.create, group.add_member or grant.set.
    """
    target: dict[str, Any]
    at: Timestamp


class RunAgentInput(BaseModel):
    """
    An AG-UI run request (https://docs.ag-ui.com); only the fields /suggest reads are listed.
    """

    model_config = ConfigDict(
        extra="allow",
    )
    threadId: str
    runId: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None = None
    context: list[dict[str, Any]] | None = None


class AgUiEvent(BaseModel):
    """
    One AG-UI event (https://docs.ag-ui.com), by `type`.
    """

    model_config = ConfigDict(
        extra="allow",
    )
    type: str


class ToolMenuItem(BaseModel):
    server: str
    """
    Its name in MCP_SERVERS.
    """
    label: str
    chip: str
    """
    The chip's text in the composer.
    """
    description: str | None
    icon: str | None
    mode: Literal["auto", "manual"]
    callable: list[str]
    """
    Tools the app may call with POST /tools/{server}/{tool}.
    """


type SkillMode = Literal["auto", "manual", "off"]


type SkillModeOrNull = SkillMode | None


type SkillSource = Literal["builtin", "workspace", "hub", "draft"]


class HubPin(BaseModel):
    """
    An installed hub skill's version, the newest one to update to, and their standing.
    """

    version: int
    latest: int
    """
    The newest version that isn't yanked.
    """
    verified: bool
    yanked: bool
    yankReason: str | None


class SkillInfo(BaseModel):
    name: str
    description: str
    argumentHint: str | None
    """
    Shown after /name in the slash menu, such as [file].
    """
    source: SkillSource
    path: str | None
    """
    Its SKILL.md in the workspace; null for built-in skills.
    """
    modelInvocable: bool
    """
    False when its front matter says disable-model-invocation: never auto.
    """
    userInvocable: bool
    """
    False when its front matter says user-invocable: false: no /name.
    """
    needsExecution: bool
    """
    It ships scripts or asks for a shell.
    """
    mode: SkillMode
    defaultMode: SkillMode
    workspaceMode: SkillModeOrNull
    userMode: SkillModeOrNull
    chatMode: SkillModeOrNull
    hub: HubPin | None
    plugin: str
    """
    The plugin it belongs to, as PluginInfo's id (e.g. builtin:papers, hub:report, workspace:skills).
    """


class PluginServer(BaseModel):
    name: str
    """
    Its name in MCP_SERVERS, or in the plugin's .mcp.json.
    """
    configured: bool
    """
    It can be in runs: MCP_SERVERS has it, or (a hub plugin's own) a hub admin approved it at its
    URL. False: the plugin names a server this deployment lacks, or its own one is held.

    """
    label: str | None
    """
    Its "+" menu entry; null when it isn't in the menu.
    """
    chip: str | None
    mode: Literal["auto", "manual", "off"] | None
    """
    The mode it is in for you (and the chat in ?thread=): auto, its tools are in every run;
    manual, only in chats with its chip on; off, in no run and not in the "+" menu. Null
    when it isn't configured.

    """
    defaultMode: Literal["auto", "manual"] | None
    """
    Its mode with no choice made: MCP_SERVERS' ui.mode (auto without one); manual for a hub
    plugin's own (it has no "+" menu entry, so it is in runs while its plugin is Auto). Null when
    it isn't configured.

    """
    approval: Literal["approved", "awaiting", "workspace"] | None
    """
    For a server the plugin brings in its .mcp.json: approved, a hub admin approved it at this
    URL; awaiting, not yet, so no run gets it; workspace, a workspace plugin's, which runs only
    once published to the hub and approved. Null for the deployment's servers.

    """
    url: str | None
    """
    The URL of a server the plugin brings; null for the deployment's servers.
    """


class RunServer(BaseModel):
    name: str
    """
    Its name in MCP_SERVERS, or a hub plugin's .mcp.json; its tools reach Claude as mcp__<name>__<tool>.
    """
    plugin: str
    """
    The plugin it belongs to, as GET /plugins names it. A hub plugin's server is here only once a
    hub admin approved it at its URL, while the plugin is Auto, and never with ${VAR} or a command.

    """
    mode: Literal["auto", "manual"]
    """
    auto: in every run; manual: only in runs with its chip on (knowledge_chatroom.tools, or chipOn). Off servers are left out.
    """
    access: list[Literal["identity", "storage", "memory", "exchange"]]
    """
    The tokens each run sends it; trade the run's own for them at POST /identity/mcp-tokens.
    """
    label: str | None
    """
    Its entry in the chat's + menu; null when it has none.
    """
    chip: str | None
    """
    The chip's text while it is on in a chat.
    """
    chipOn: bool
    """
    Its chip is saved as on in this chat (the chat's mode is auto), whatever knowledge_chatroom.tools says.
    """
    config: dict[str, Any]
    """
    Claude Code's entry for it: {type: http | sse, url, headers?} or {type: stdio, command,
    args?, env?}, with ${VAR} left unfilled.

    """


class RunSkillFile(BaseModel):
    path: str
    """
    Inside the skill's folder, e.g. SKILL.md.
    """
    content: str
    """
    The file's bytes in base64.
    """


class SkillList(BaseModel):
    skills: list[SkillInfo]
    canSetDefaults: bool
    """
    Editor at the root: may set defaults and add skills.
    """
    canPublish: bool
    """
    Owner at the root.
    """
    hub: bool
    """
    There is a hub (it needs storage).
    """
    scripts: bool
    """
    Skills' scripts run (SKILL_SCRIPTS=on).
    """


class SkillContentFile(BaseModel):
    path: str
    """
    Path inside the skill folder, e.g. SKILL.md or reference/template.md.
    """
    size: int
    sha256: str
    binary: bool
    content: str | None
    """
    UTF-8 text content; null for binary files.
    """


class SkillTrialState(BaseModel):
    active: bool
    """
    Whether this chat thread is currently pinned to test the user's draft.
    """
    stale: bool
    """
    True when the user's draft changed since it was pinned for this chat.
    """
    scriptsStripped: bool
    """
    True when scripts in the draft are withheld because the user is not an editor.
    """


class ScanFlag(BaseModel):
    kind: Literal[
        "scripts", "network", "large", "binary", "hidden-text", "instructions"
    ]
    path: str
    line: int | None
    detail: str


class HubListing(BaseModel):
    """
    A hub entry: a plugin, or one skill published on its own (a one-skill plugin). For a plugin,
    `modelInvocable`, `userInvocable` and `needsExecution` say whether any of its skills is so.

    """

    name: str
    kind: Literal["skill", "plugin"]
    """
    How `latest` is laid out: one skill folder, or a plugin folder in Claude Code's layout.
    """
    skills: list[str]
    """
    The skills `latest` brings: a skill's own name, or a plugin's skills/ folders.
    """
    description: str
    argumentHint: str | None
    modelInvocable: bool
    userInvocable: bool
    needsExecution: bool
    publisher: str | None
    """
    Who first published it.
    """
    mine: bool
    """
    You published it.
    """
    latest: int
    verified: bool
    """
    About `latest`.
    """
    yanked: bool
    """
    About `latest`.
    """
    flags: int
    """
    How many scan flags `latest` has.
    """
    updatedAt: Timestamp
    installed: int | None
    """
    The version installed in this workspace.
    """
    reports: int | None
    """
    Open reports
    """
    serversAwaiting: int
    """
    How many servers its versions (not yanked) bring at URLs no hub admin approved, counting each
    server and URL once. No run gets those.

    """


class HubVersion(BaseModel):
    version: int
    publishedAt: Timestamp
    publishedBy: str | None
    files: int
    size: int
    needsExecution: bool
    verified: bool
    yanked: bool
    yankReason: str | None
    flags: list[ScanFlag]


class HubReport(BaseModel):
    id: str
    version: int | None
    reason: str
    reporter: str | None
    createdAt: Timestamp


type ServerAccess = Literal["identity", "storage", "memory"]


class HubList(BaseModel):
    skills: list[HubListing]
    canInstall: bool
    canPublish: bool
    isAdmin: bool


class HubDiffFile(BaseModel):
    path: str
    change: Literal["added", "removed", "changed"]
    before: str | None
    after: str | None
    binary: bool


class HubDiff(BaseModel):
    name: str
    from_: Annotated[int, Field(alias="from")]
    to: int
    files: list[HubDiffFile]
    flags: list[ScanFlag]
    """
    What the scan found in `to`.
    """


type MemoryType = Literal["preference", "profile", "project", "reference", "feedback"]


type MemoryMode = Literal["on", "ask", "off"]


type MemoryAuthor = Literal["user", "agent"]


class MemoryInput(BaseModel):
    description: str
    """
    One line; it goes in the index.
    """
    type: str
    """
    One of MemoryType.
    """
    body: str
    """
    The note
    """


class MemorySummary(BaseModel):
    name: str
    description: str
    type: MemoryType
    version: int
    createdBy: MemoryAuthor
    updatedBy: MemoryAuthor
    archived: bool
    createdAt: Timestamp
    updatedAt: Timestamp
    lastUsedAt: Timestamp | None


class MemoryNote(MemorySummary):
    body: str


class MemoryVersion(BaseModel):
    version: int
    description: str
    type: MemoryType
    body: str
    changedBy: MemoryAuthor
    threadId: str | None
    createdAt: Timestamp


class Shared(BaseModel):
    """
    For a shared note, which one and where it lives.
    """

    id: str
    label: str


class MemoryEvent(BaseModel):
    """
    What Claude did with a note in a run, as the chat shows it.
    """

    id: str
    name: str
    description: str
    kind: Literal["read", "create", "update", "archive", "propose"]
    version: int
    shared: Shared | None = None
    """
    For a shared note, which one and where it lives.
    """


class MemoryActivity(MemoryEvent):
    threadId: str
    source: Literal["chat", "learn", "inbox"]
    at: Timestamp
    undone: bool
    undoable: bool
    """
    Still the note's latest change, so Undo can take it back.
    """


class InboxItem(BaseModel):
    """
    A change Claude proposed, waiting for the user.
    """

    id: str
    op: Literal["add", "update", "delete"]
    name: str
    description: str | None
    type: MemoryType | None
    body: str | None
    baseVersion: int | None
    """
    The note's version the change was made against.
    """
    source: Literal["chat", "learn", "import"]
    threadId: str | None
    reason: str | None
    createdAt: Timestamp


class MemorySettings(BaseModel):
    mode: MemoryMode
    incognito: bool


class MemoryImport(BaseModel):
    proposed: int
    """
    Notes now waiting in the inbox.
    """
    skipped: int
    """
    Notes left out: invalid, or the inbox was full.
    """
    how: Literal["files", "text", "whole"]
    """
    files: front matter read as is; text: the model sorted plain text; whole: the model wasn't available, so the text is one note.
    """


type SharedScope = Literal["workspace", "node", "group"]


type SharedMode = Literal["auto", "manual", "off"]


class SharedTarget(BaseModel):
    """
    A place for shared memory: the workspace, a knowledge node (`nodeId`) or a group (`groupId`).
    """

    scope: SharedScope
    nodeId: str | None = None
    groupId: str | None = None


class SharedPlace(BaseModel):
    scope: SharedScope
    nodeId: str | None
    groupId: str | None
    label: str
    """
    "Workspace", the node's or the group's name.
    """


class Pack(BaseModel):
    """
    Installed from a memory pack, read-only until the pack is forked.
    """

    installId: str
    name: str
    version: int


class SharedSummary(BaseModel):
    id: str
    name: str
    description: str
    type: MemoryType
    version: int
    place: SharedPlace
    canEdit: bool
    """
    You can edit it, set it for everyone, and decide its proposals.
    """
    mode: SharedMode
    myMode: SharedMode | None
    everyoneMode: SharedMode
    updatedAt: Timestamp
    pack: Pack | None
    """
    Installed from a memory pack, read-only until the pack is forked.
    """


class SharedNote(SharedSummary):
    body: str


class SharedVersion(BaseModel):
    version: int
    description: str
    type: MemoryType
    body: str
    changedBy: str | None
    changedAs: MemoryAuthor
    createdAt: Timestamp


class SharedProposal(BaseModel):
    id: str
    op: Literal["add", "update", "delete"]
    place: SharedPlace
    memoryId: str | None
    name: str
    description: str | None
    type: MemoryType | None
    body: str | None
    baseVersion: int | None
    author: str | None
    """
    The person, or the person Claude was working for.
    """
    authorType: MemoryAuthor
    mine: bool
    canDecide: bool
    threadId: str | None
    reason: str | None
    createdAt: Timestamp


class SharedTargetPlace(SharedPlace):
    canEdit: bool


class PackNote(BaseModel):
    name: str
    description: str
    type: MemoryType
    body: str


class PackVersion(BaseModel):
    version: int
    description: str
    notes: int
    flags: list[ScanFlag]
    publishedBy: str | None
    publishedAt: Timestamp
    verified: bool
    yanked: bool
    yankReason: str | None


class PackListing(BaseModel):
    name: str
    owner: str | None
    mine: bool
    latest: PackVersion | None
    """
    The newest version that isn't yanked; null when all are.
    """
    updatedAt: Timestamp


class PackDetail(PackListing):
    versions: list[PackVersion]
    version: PackVersion
    notes: list[PackNote]
    isAdmin: bool


class PackInstall(BaseModel):
    id: str
    name: str
    version: int
    latest: int | None
    """
    A newer version that isn't yanked, if any.
    """
    place: SharedPlace
    canEdit: bool
    notes: int
    installedAt: Timestamp


class Limits(BaseModel):
    notes: int
    body: int
    description: int
    index: int


class MemoryOverview(MemorySettings):
    notes: list[MemorySummary]
    """
    Your notes, archived ones last.
    """
    inbox: list[InboxItem]
    shared: list[SharedSummary]
    sharedProposals: list[SharedProposal]
    """
    Open proposals you decide or made.
    """
    targets: list[SharedTargetPlace]
    """
    The places you can share to.
    """
    installs: list[PackInstall]
    """
    Packs installed in places you read.
    """
    types: list[MemoryType]
    searchSentTo: str | None = None
    """
    Present when the deployment embeds text with an outside API (`EMBEDDING_BASE_URL`):
    that API's host. Claude's `memory_search` then sends the text of your notes there.
    Absent when the embedding model runs on the server, or search by meaning is off.

    """
    limits: Limits


class DeletedFlag(BaseModel):
    id: str
    deleted: Literal[True]


class RenameFileRequest(BaseModel):
    path: str
    """
    The new path.
    """


class DeleteFileResponse(BaseModel):
    deleted: str
    """
    The path.
    """


class CreateNodeRequest(BaseModel):
    parentId: str | None
    """
    null for a top-level node.
    """
    name: str


class GetNodeResponse(BaseModel):
    node: KnowledgeNode
    lineage: list[KnowledgeNode]


class RenameNodeRequest(BaseModel):
    name: str


class DeleteNodeResponse(BaseModel):
    deleted: str
    """
    The id.
    """


class KeepItem(BaseModel):
    principalType: Literal["user", "group"]
    principalId: str


class SetNodeRestrictionRequest(BaseModel):
    restricted: bool
    keep: list[KeepItem] | None = None
    """
    Users and groups who would lose access and keep their role there.
    """


class CreateExperimentRequest(ExperimentInput):
    nodeId: str | None
    title: Annotated[str, Field(max_length=200)]


class UploadExperimentRequest(BaseModel):
    model_config = ConfigDict(
        extra="allow",
    )
    __pydantic_extra__: dict[str, bytes]
    meta: ExperimentUploadMeta


class ImportFolderAsExperimentRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    node: str | None
    """
    The folder's node; null for the workspace root.
    """
    folder: Annotated[str, Field(min_length=1)]
    destination: str | None = None
    """
    Where the experiment goes; the folder's node when left out.
    """
    title: Annotated[str | None, Field(max_length=200)] = None
    """
    The folder's name when left out.
    """
    hypothesis: str | None = None
    status: Literal["draft", "shared"] | None = "draft"
    move: bool | None = False
    pointer: bool | None = False


class DeleteExperimentResponse(BaseModel):
    deleted: str
    """
    The id.
    """


class StartRunRequest(BaseModel):
    nodeId: str | None = None
    """
    The node to fork; null or left out for the workspace root (with rerunOf, the old run's place).
    """
    title: Annotated[str | None, Field(max_length=200)] = None
    """
    Required unless rerunOf.
    """
    hypothesis: str | None = None
    params: dict[str, Any] | None = None
    inputs: list[RunInputSource] | None = None
    rerunOf: str | None = None
    """
    The run to run again.
    """
    provenance: CallerProvenance | None = None


class AddRunInputsRequest(BaseModel):
    inputs: list[RunInputSource]


class HandOverExperimentRequest(BaseModel):
    userId: str
    keepAsCollaborator: bool | None = True


class StartExperimentRunRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    label: Annotated[str | None, Field(max_length=200)] = None
    params: dict[str, Any] | None = None
    inputs: list[RunInputSource] | None = None
    provenance: CallerProvenance | None = None


class AddCommentRequest(BaseModel):
    body: Annotated[str, Field(max_length=10000)]
    runId: str | None = None
    threadId: str | None = None


class EditCommentRequest(BaseModel):
    body: Annotated[str, Field(max_length=10000)]
    editedAt: Timestamp | None
    """
    The comment's editedAt when you opened it; null if it hadn't been edited.
    """


class ListCommentVersionsResponse(BaseModel):
    versions: list[CommentVersion]


class ProposeConclusionRequest(BaseModel):
    text: Annotated[str, Field(max_length=10000)]
    path: str | None = None
    """
    A .md file on the node.
    """
    mode: Literal["new", "section"] | None = "new"
    base: str | None = None
    """
    The sha256 of the file the section adds to; null (or left out) for a new file.
    """


class UpdateRunRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    label: Annotated[str | None, Field(max_length=200)] = None
    archived: bool | None = None


class DeleteRunResponse(BaseModel):
    deleted: str
    """
    The id.
    """


class FinishRunByIdRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    results: dict[str, Any]
    state: Literal["done", "failed"] | None = "done"


class RerunRunRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    experiment: str | None = None


class ListRunFilesResponse(BaseModel):
    files: list[RunFile]
    taken: RunRecordTaken


class SearchResponse(BaseModel):
    results: list[SearchHit]


class PromoteExperimentRequest(BaseModel):
    experimentId: str
    paths: list[str] | None = None
    """
    Only these files; all changed files when left out.
    """
    note: str | None = None


class ListPromotableResponse(BaseModel):
    files: list[Promotable]


class DecideProposalRequest(BaseModel):
    sha256: str | None = None
    """
    For accept, the proposed content reviewed (the proposal's `sha256`).
    """
    base: str | None = None
    """
    For accept, the sha256 of the file the proposal was compared with; null when
    there was no file. Left out, the file is replaced whatever it holds.

    """


class ListChatsResponse(BaseModel):
    threads: list[ChatSummary]
    nextCursor: str | None


class GetChatResponse(BaseModel):
    chat: ChatSummary
    messages: list[Any]
    """
    AG-UI messages.
    """


class UpdateChatRequest(BaseModel):
    name: str | None = None
    archived: bool | None = None


class DeleteChatResponse(BaseModel):
    deleted: str
    """
    The id.
    """


class Replaces(BaseModel):
    """
    The share's id and revision. Both, as sharing again after stopping makes another share, whose revisions start over.
    """

    id: str
    revision: int


class ShareChatRequest(BaseModel):
    replaces: Replaces | None
    """
    The share's id and revision. Both, as sharing again after stopping makes another share, whose revisions start over.
    """
    version: str | None = None
    """
    Needed to share a chat the first time. Without it the copy stays as it is.
    """
    users: list[str]
    groups: list[str]


class ShareChatResponse(BaseModel):
    error: str
    changed: Literal[True]


class UnshareChatResponse(BaseModel):
    deleted: str
    """
    The id.
    """


class ListChatRunsResponse(BaseModel):
    runs: list[ChatRun]
    nextCursor: str | None = None
    """
    Present in paged responses. Use it to request the next page. Null means the end.
    """


class SaveChatRunRequest(BaseModel):
    agentId: str
    runId: str
    parentRunId: str | None = None
    events: list[Any]
    """
    The run's AG-UI events.
    """
    messages: list[Any]
    """
    The whole conversation after the run (AG-UI messages).
    """
    name: str | None = None
    """
    The chat's name if it has none yet.
    """


class ListSharedChatsResponse(BaseModel):
    chats: list[SharedChat]
    nextCursor: str | None


class ListWorkspacesResponse(BaseModel):
    workspaces: list[Workspace]
    canCreate: bool
    """
    False when the server's WORKSPACE_CREATORS doesn't name you.
    """


type Level = Annotated[str, Field(min_length=1)]


class CreateWorkspaceRequest(BaseModel):
    name: Annotated[str, Field(max_length=200, min_length=1)]
    slug: Annotated[
        str | None, Field(max_length=48, pattern="^[a-z0-9]+(-[a-z0-9]+)*$")
    ] = None
    """
    The address in `/w/<slug>`; lower-case letters and digits in dash-separated runs.
    """
    levels: Annotated[list[Level] | None, Field(max_length=10)] = None


class UpdateWorkspaceRequest(BaseModel):
    name: Annotated[str | None, Field(max_length=200, min_length=1)] = None
    status: WorkspaceStatus | None = None


class AddWorkspaceMemberRequest(BaseModel):
    userId: str
    role: Literal["member", "admin"]
    access: Literal["none", "viewer", "editor"] | None = None


class Member(BaseModel):
    id: str
    role: WorkspaceRole


class AddWorkspaceMemberResponse(BaseModel):
    member: Member


class ChangeWorkspaceMemberRoleRequest(BaseModel):
    role: WorkspaceRole


class ChangeWorkspaceMemberRoleResponse(BaseModel):
    member: Member


class Removed(BaseModel):
    grants: int
    groups: int
    collaborations: int


class RemoveWorkspaceMemberResponse(BaseModel):
    removed: Removed


class User1(BaseModel):
    id: str
    name: str | None


class LookUpWorkspaceUserResponse(BaseModel):
    user: User1


type Places = Annotated[list[PipelinePlace], Field(max_length=50, min_length=1)]


class CreatePipelineRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    name: Annotated[str, Field(max_length=200, min_length=1)]
    places: Places | None
    operations: Annotated[list[PipelineOperation], Field(min_length=1)]
    expiresInDays: Annotated[int | None, Field(ge=1)] = None
    """
    Its key's lifetime; 90 by default, at most PIPELINE_KEY_MAX_DAYS (365).
    """


class UpdatePipelineRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    name: Annotated[str | None, Field(max_length=200, min_length=1)] = None
    places: Places | None = None
    operations: Annotated[list[PipelineOperation] | None, Field(min_length=1)] = None


class RevokePipelineResponse(BaseModel):
    revoked: Literal[True]


class HandOverPipelineRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    userId: str


class AddPipelineKeyRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    expiresInDays: Annotated[int | None, Field(ge=1)] = None


class AddPipelineKeyResponse(BaseModel):
    key: NewPipelineKey


class RevokePipelineKeyResponse(BaseModel):
    revoked: Literal[True]


class DismissAnnouncementRequest(BaseModel):
    round: Annotated[int, Field(ge=1)]


class MarkNotificationsReadRequest(BaseModel):
    items: Annotated[list[SeenNotification], Field(max_length=500)]


class AddPlatformAdminRequest(BaseModel):
    userId: str


type ChangeAnnouncementRequest = AnnouncementEdit | AnnouncementEnd


class FindPlatformUserResponse(BaseModel):
    user: PlatformPerson


class AddPlatformWorkspaceOwnerRequest(BaseModel):
    userId: str
    fullAccess: bool | None = False


class GetMyAccessResponse(BaseModel):
    me: User | None
    rootRole: RoleOrNull


class ListUsersResponse(BaseModel):
    users: list[UserSummary]


class ListPeopleResponse(BaseModel):
    people: list[Person1]


class ListGroupsResponse(BaseModel):
    groups: list[Group1]


class CreateGroupRequest(BaseModel):
    parentId: str | None
    name: str


class RenameGroupRequest(BaseModel):
    name: str


class RenameGroupResponse(BaseModel):
    ok: Literal[True]


class DeleteGroupResponse(BaseModel):
    ok: Literal[True]


class AddGroupMemberResponse(BaseModel):
    ok: Literal[True]


class RemoveGroupMemberResponse(BaseModel):
    ok: Literal[True]


class ListGrantsResponse(BaseModel):
    grants: list[Grant]


class SetGrantRequest(BaseModel):
    node: str | None
    """
    null for the whole workspace.
    """
    principalType: Literal["user", "group"]
    principalId: str
    role: Role


class RevokeGrantResponse(BaseModel):
    ok: Literal[True]


class GetAuditLogResponse(BaseModel):
    entries: list[AuditEntry]
    next: str | None
    """
    The `before` of the next page; null on the last.
    """


class GetHealthResponse(BaseModel):
    status: Literal["ok"]
    rowSecurity: Literal["on", "off"] | None = None
    """
    Once storage is open: whether Postgres enforces access too (row-level
    security). `off` means only the app's own checks apply; the database user
    can't use the restricted role. Absent before storage opens and without a database.

    """


class GetHealthResponse1(BaseModel):
    status: Literal["degraded"]
    database: Literal["ready", "behind", "ahead", "down"]
    """
    `down`: it can't be reached. `behind`: migrations are not applied yet.
    `ahead`: it has migrations this server doesn't know. `ready`: its migrations
    are applied, and something else keeps storage closed (see `rowSecurity`).

    """
    rowSecurity: Literal["on", "off"] | None = None
    """
    As in the 200 answer. `off` here with `ROW_SECURITY=required` is why storage is refused.
    """


class GetIdentityPublicKeyResponse(BaseModel):
    alg: Literal["Ed25519"]
    key: str
    """
    The raw public key
    """


class StartLoginSessionRequest(BaseModel):
    refreshToken: str | None = None
    """
    The login provider's refresh token for this sign-in.
    """


class TradeMcpTokensRequest(BaseModel):
    servers: Annotated[
        dict[str, list[Literal["identity", "storage", "memory", "exchange"]]],
        Field(max_length=32),
    ]
    """
    The tokens wanted, by server name.
    """


class Tokens(BaseModel):
    identity: str | None = None
    storage: str | None = None
    memory: str | None = None


class ListToolsResponse(BaseModel):
    tools: list[ToolMenuItem]


class CallToolRequest(BaseModel):
    arguments: dict[str, Any]


class CallToolResponse(BaseModel):
    result: Any
    """
    Its structured content, or the JSON in its text, or null.
    """
    text: str


class ImportSkillResponse(BaseModel):
    name: str
    path: str
    """
    Its SKILL.md, or the plugin's plugin.json / .claude-plugin/plugin.json, in the workspace.
    """
    files: int
    plugin: str
    """
    The plugin it is now in: `workspace:<name>` for a plugin, else `workspace:skills`.
    """
    commands: list[str]
    """
    The plugin's slash commands that became skills, by their skill names.
    """


class RecordSkillUseRequest(BaseModel):
    thread: Annotated[str, Field(max_length=200)]
    run: Annotated[str | None, Field(max_length=200)] = None
    skill: str
    trigger: Literal["slash", "model"]
    """
    `/name` in the message, or Claude chose it.
    """


class RecordSkillUseResponse(BaseModel):
    skill: str
    source: SkillSource
    trigger: Literal["slash", "model"]


class SetSkillModeRequest(BaseModel):
    mode: SkillModeOrNull
    scope: Literal["user", "workspace", "chat"] | None = "user"
    """
    `workspace` needs editor access at the root.
    """
    thread: str | None = None
    """
    The chat
    """


class DeleteSkillResponse(BaseModel):
    name: str
    deleted: int
    """
    How many files.
    """


class File1(BaseModel):
    path: str
    sha256: str


class EnableSkillTrialRequest(BaseModel):
    thread: Annotated[str, Field(max_length=200)]
    files: list[File1]
    """
    The draft's [{path, sha256}] manifest that the author reviewed in the browser.
    """


class DisableSkillTrialResponse(BaseModel):
    name: str
    active: bool


class SetPluginModeRequest(BaseModel):
    mode: SkillModeOrNull
    scope: Literal["user", "workspace", "chat"] | None = "user"
    """
    `workspace` needs editor access at the root.
    """
    thread: str | None = None
    """
    The chat
    """


class PublishHubSkillRequest1(BaseModel):
    skill: str
    """
    The workspace skill's name.
    """


class PublishHubSkillRequest2(BaseModel):
    plugin: str
    """
    The workspace plugin's name (workspace:<name> in GET /plugins).
    """


type PublishHubSkillRequest = PublishHubSkillRequest1 | PublishHubSkillRequest2


class PublishHubSkillResponse(BaseModel):
    name: str
    version: int
    unchanged: bool


class InstallHubSkillRequest(BaseModel):
    version: Annotated[int | None, Field(ge=1)] = None
    """
    Leave out for the newest.
    """


class InstallHubSkillResponse(BaseModel):
    name: str
    version: int


class UninstallHubSkillResponse(BaseModel):
    name: str
    installed: None


class ForkHubSkillResponse(BaseModel):
    name: str
    path: str
    """
    Its SKILL.md, or a plugin's .claude-plugin/plugin.json, in the workspace.
    """


class ApproveHubServerRequest(BaseModel):
    server: str
    url: str
    approved: bool | None = True
    access: list[ServerAccess] | None = []


class ApproveHubServerResponse(BaseModel):
    name: str
    server: str
    url: str
    granted: list[ServerAccess] | None


class VerifyHubSkillRequest(BaseModel):
    version: Annotated[int, Field(ge=1)]
    verified: bool | None = True


class VerifyHubSkillResponse(BaseModel):
    name: str
    version: int
    verified: bool


class YankHubSkillRequest(BaseModel):
    version: Annotated[int, Field(ge=1)]
    yanked: bool | None = True
    reason: str | None = None


class YankHubSkillResponse(BaseModel):
    name: str
    version: int
    yanked: bool


class ReportHubSkillRequest(BaseModel):
    reason: str
    version: Annotated[int | None, Field(ge=1)] = None


class DismissHubReportResponse(BaseModel):
    id: str
    dismissed: Literal[True]


class SetMemorySettingsRequest(BaseModel):
    mode: MemoryMode | None = None
    thread: str | None = None
    """
    The chat
    """
    incognito: bool | None = None


class GetMemoryActivityResponse(BaseModel):
    activity: list[MemoryActivity]


class AcceptMemoryChangeResponse(BaseModel):
    id: str
    status: Literal["accepted"]
    note: MemoryNote | None
    """
    The note now; null when the change deleted it.
    """


class RejectMemoryChangeResponse(BaseModel):
    id: str
    status: Literal["rejected"]


class ImportMemoryRequest(BaseModel):
    text: str | None = None
    label: str | None = None
    """
    Where it came from
    """


class GetMemoryNoteResponse(BaseModel):
    note: MemoryNote
    versions: list[MemoryVersion]


class SaveMemoryNoteResponse(BaseModel):
    note: MemoryNote


class DeleteMemoryNoteResponse(BaseModel):
    name: str
    deleted: Literal[True]


class RestoreMemoryNoteRequest(BaseModel):
    version: Annotated[int, Field(ge=1)]


class RestoreMemoryNoteResponse(BaseModel):
    note: MemoryNote


class ArchiveMemoryNoteRequest(BaseModel):
    archived: bool | None = True


class ArchiveMemoryNoteResponse(BaseModel):
    note: MemoryNote


class UndoMemoryChangeResponse(BaseModel):
    name: str
    note: MemoryNote | None
    """
    The note now; null when undoing removed it.
    """


class ShareMemoryNoteRequest(SharedTarget, MemoryInput):
    name: str


class ShareMemoryNoteResponse(BaseModel):
    note: SharedNote | None
    proposal: SharedProposal | None


class DecideSharedMemoryProposalResponse(BaseModel):
    id: str
    status: Literal["accept", "reject", "withdraw"]
    note: SharedNote | None
    """
    The note after an accepted change; otherwise null.
    """


class GetSharedMemoryNoteResponse(BaseModel):
    note: SharedNote
    versions: list[SharedVersion]


class UpdateSharedMemoryNoteRequest(MemoryInput):
    version: int | None = None
    """
    Refuse (409) if the note is past this version.
    """


class UpdateSharedMemoryNoteResponse(BaseModel):
    note: SharedNote


class SetSharedMemoryModeRequest(BaseModel):
    mode: SharedMode | None = None
    """
    null clears your own choice.
    """
    everyone: bool | None = False


class SetSharedMemoryModeResponse(BaseModel):
    note: SharedSummary


class ListMemoryPacksResponse(BaseModel):
    packs: list[PackListing]
    canPublish: bool
    """
    Owner at the root.
    """
    isAdmin: bool


class PublishMemoryPackRequest(SharedTarget):
    name: str
    description: str


class PublishMemoryPackResponse(BaseModel):
    name: str
    version: int
    unchanged: bool


class GetMemoryPackResponse(BaseModel):
    pack: PackDetail


class InstallMemoryPackRequest(SharedTarget):
    version: Annotated[int | None, Field(ge=1)] = None


class InstallMemoryPackResponse(BaseModel):
    install: PackInstall


class VerifyMemoryPackRequest(BaseModel):
    version: Annotated[int, Field(ge=1)]
    verified: bool | None = True


class VerifyMemoryPackResponse(BaseModel):
    pack: PackDetail


class YankMemoryPackRequest(BaseModel):
    version: Annotated[int, Field(ge=1)]
    yanked: bool | None = True
    reason: str | None = None


class YankMemoryPackResponse(BaseModel):
    pack: PackDetail


class ForkMemoryPackResponse(BaseModel):
    id: str
    notes: int


class Tool(BaseModel):
    name: str
    description: str
    inputSchema: dict[str, Any]
    """
    A JSON Schema.
    """


class GetMemoryAgentResponse(BaseModel):
    prompt: str
    tools: list[Tool]


class CallMemoryToolRequest(BaseModel):
    """
    The tool's arguments, as its inputSchema says.
    """

    model_config = ConfigDict(
        extra="allow",
    )


class CallMemoryToolResponse(BaseModel):
    text: str
    isError: bool
    events: list[MemoryEvent]
    """
    The notes this call read or changed, for the chat's "Used / Updated" line.
    """
    tainted: bool
    """
    Whether the run's later changes wait in the inbox (reading a shared note or a past chat sets it).
    """


type ExchangedTokens = dict[str, ExchangedToken]
"""
What came of `exchange` for each server asked for, by name.
"""


class McpTokensRefused(BaseModel):
    error: str
    exchanged: ExchangedTokens | None = None


class MemberRemoval(BaseModel):
    grants: int
    """
    Their direct grants in the workspace.
    """
    collaborations: int
    """
    How many Experiments they collaborate on.
    """
    groups: list[MemberRemovalGroup]
    experiments: list[MemberRemovalExperiment]
    """
    Shared or archived Experiments they maintain that you can see.
    """


class WorkspaceMember(BaseModel):
    id: str
    name: str | None
    role: WorkspaceRole
    email: str | None = None
    """
    For Owners and Admins only.
    """
    createdAt: Timestamp | None = None
    lastSeenAt: Timestamp | None = None


class PlatformWorkspaceOwner(BaseModel):
    id: str
    name: str | None
    email: str | None
    lastSeenAt: Timestamp | None


class NewReport(BaseModel):
    kind: ReportKind
    message: Annotated[str, Field(max_length=5000, min_length=1)]
    workspaceId: str | None
    """
    The workspace it is about, which the user belongs to; null for none.
    """
    details: ReportDetails | None
    """
    Null when the person took them out.
    """
    chat: ReportChat | None = None
    """
    Only when the person chose to include it.
    """
    screenshots: Annotated[list[NewReportScreenshot], Field(max_length=3)]


class Report(BaseModel):
    """
    A report as its sender sees it.
    """

    id: str
    kind: ReportKind
    message: str
    details: ReportDetails | None
    """
    Null when the person took them out.
    """
    chat: ReportChat | None
    """
    Null when the person didn't include it, and once it was deleted (`cleanedAt`).
    """
    status: ReportStatus
    fixedVersion: str | None
    createdAt: Timestamp
    attachments: list[ReportScreenshot]
    cleanedAt: Timestamp | None
    """
    When its screenshots and chat text were deleted, REPORT_RETENTION_DAYS after it was fixed or closed.
    """


class ReportPage(BaseModel):
    retentionDays: int
    """
    How many days a report keeps its screenshots and chat text once it is fixed or closed (REPORT_RETENTION_DAYS).
    """
    reports: list[Report]
    next: str | None
    """
    The next page's `before`; null on the last page.
    """


class ReportAnswer(BaseModel):
    report: Report


class PlatformReport(BaseModel):
    """
    A report as the platform admins see it.
    """

    id: str
    kind: ReportKind
    message: str
    details: ReportDetails | None
    """
    Null when the person took them out.
    """
    chat: ReportChat | None
    """
    Null when the person didn't include it, and once it was deleted (`cleanedAt`).
    """
    status: ReportStatus
    fixedVersion: str | None
    createdAt: Timestamp
    attachments: list[ReportScreenshot]
    cleanedAt: Timestamp | None
    """
    When its screenshots and chat text were deleted, REPORT_RETENTION_DAYS after it was fixed or closed.
    """
    from_: Annotated[PlatformPerson | None, Field(alias="from")]
    """
    Who sent it; null once their account is gone.
    """
    workspace: PlatformReportWorkspace | None
    """
    The workspace it was sent from, unless the person took the details out.
    """
    note: str | None
    """
    The admins' own; its sender never gets it.
    """
    revision: int
    """
    Goes up with every change.
    """
    updatedAt: Timestamp


class PlatformReportPage(BaseModel):
    reports: list[PlatformReport]
    next: str | None
    """
    The next page's `before`; null on the last page.
    """


class PlatformReportAnswer(BaseModel):
    report: PlatformReport


class PlatformAdminAdded(BaseModel):
    at: Timestamp
    by: PlatformWorkspaceCreator | None


class PlatformActivityEntry(BaseModel):
    id: str
    at: Timestamp
    action: Literal[
        "admin.add",
        "admin.remove",
        "announcement.publish",
        "announcement.edit",
        "announcement.end",
    ]
    actor: PlatformPerson | None
    """
    Who did it; null once their account is gone.
    """
    user: PlatformPerson | None
    """
    Who was added or removed; null once their account is gone, and for announcements.
    """
    announcement: LoggedAnnouncement | None
    """
    The announcement and what it said then; null for changes to the admins.
    """


class Announcement(BaseModel):
    id: str
    round: int
    """
    Goes up when an edit shows it again to the people who closed it.
    """
    kind: AnnouncementKind
    text: str
    """
    Plain text; not Markdown or HTML.
    """
    link: str | None
    startsAt: str | None
    """
    When the maintenance starts; null for info.
    """
    endsAt: str | None
    showUntil: Timestamp
    closed: bool
    """
    Whether the user closed this round.
    """


class Announcements(BaseModel):
    announcements: list[Announcement]
    now: Timestamp
    """
    The server's clock, to tell how long each still shows.
    """


class NotificationProposal(BaseModel):
    """
    A proposal of the user's, or of Claude's for them, that someone else decided.
    """

    id: str
    decision: Literal["accepted", "rejected"]
    author: Literal["user", "agent"]
    path: str
    node: NamedNode | None
    """
    The node the file is in; null at the workspace root.
    """
    fileExists: bool
    """
    Whether there is a file at that path now.
    """


class PlatformAnnouncement(BaseModel):
    id: str
    round: int
    revision: int
    """
    Goes up with every change; a change names the one it replaces.
    """
    kind: AnnouncementKind
    text: str
    link: str | None
    startsAt: str | None
    endsAt: str | None
    showUntil: Timestamp
    current: bool
    """
    Whether everyone sees it now.
    """
    endedAt: str | None
    """
    When an admin ended it; null when it ends by itself.
    """
    createdAt: Timestamp
    createdBy: CreatedBy | None
    """
    Who published it; null once their account is gone.
    """


class AccessSource(BaseModel):
    role: Role
    node: NamedNode | None
    """
    The node the grant is on; null for the workspace root.
    """
    group: Collaborator | None
    """
    The group the grant goes through; null for a grant to the person.
    """
    takeover: bool
    """
    An Owner took the node over with this grant.
    """
    since: Timestamp


class Person(BaseModel):
    user: Collaborator
    role: Role
    sources: list[AccessSource]
    """
    Strongest first; the first decides the role. Empty for an Owner or Admin without Full access on the node, who gets names and roles only.
    """


class NodeAccess(BaseModel):
    nodeId: str
    restricted: bool
    inheritanceStopsAt: NamedNode | None
    """
    The nearest restricted node at or above it; grants above that don't count.
    """
    people: list[Person]


class Change(BaseModel):
    user: Collaborator
    role: RoleOrNull
    becomes: RoleOrNull
    through: AccessSource | None
    """
    The grant that gives the role being lost, or the one being gained.
    """
    experiments: Annotated[int, Field(ge=0)]
    """
    Their Experiments below the node that would close to them.
    """


class Group(BaseModel):
    group: Collaborator
    role: Role
    node: NamedNode | None
    """
    Where the grant is; null for the workspace root.
    """


class Restriction(BaseModel):
    nodeId: str
    restricted: bool
    restrictedAt: Timestamp | None
    restrictedBy: Collaborator | None
    changes: list[Change]
    """
    What switching it would change, for each person whose role would: restricting an open node, or lifting a restricted one.
    """
    groups: list[Group]
    """
    For an open node, the groups whose grants above it would stop reaching it if it were restricted, each with its strongest such grant; empty for a restricted node.
    """


class Takeover(BaseModel):
    user: Collaborator
    at: Timestamp


class Experiment(BaseModel):
    id: str
    nodeId: str | None
    """
    null at the workspace root.
    """
    authorId: str
    """
    Who created it; never changes.
    """
    authorName: str | None
    title: str
    hypothesis: str
    params: dict[str, Any]
    """
    The planned parameters; each run has the ones it ran with.
    """
    results: dict[str, Any]
    """
    Its latest live run's results; before its first run, any recorded by hand ({} with none).
    """
    status: ExperimentStatus
    state: ExperimentState
    """
    Its latest live run's state (ready with none).
    """
    forkedAt: Timestamp
    updatedAt: Timestamp
    fileCount: Annotated[int, Field(ge=0)]
    provenance: dict[str, Any]
    """
    Its latest live run's provenance (Run.provenance), or the inputs added before its first. Where a run came from; {} when nobody recorded it. Once a run finishes, `files` has the version of its models/general_rules.md at the end (null when there was none) and `reads` the reads recorded while it ran (RunRead, without `by`).
    """
    access: Literal["writer", "reader"]
    """
    writer: its maintainer or a collaborator, while it isn't archived. reader: may look.
    """
    mine: bool
    """
    Whether the asking user is its maintainer (who changes its status, deletes it and chooses who works on it).
    """
    maintainerId: str
    """
    Who is responsible for it now; its author until handed over.
    """
    maintainerName: str | None
    maintainerIsMember: bool
    """
    Whether its maintainer is still a member of the workspace.
    """
    collaborators: list[Collaborator]
    """
    Members its maintainer added to work on it.
    """
    latestRun: str | None
    """
    The id of its newest run that isn't deleted, archived or not; null when it has none, and in the ?deleted list.
    """
    deletedAt: Timestamp | None = None
    """
    Only in the ?deleted list, when it was deleted.
    """
    deletedBy: Collaborator | None = None
    """
    Only in the ?deleted list, who deleted it; null when unknown (deleted with its node) or gone.
    """
    restorable: bool | None = None
    """
    Only in the ?deleted list, false when its node was deleted too (restore answers 409).
    """


class FolderImport(BaseModel):
    title: str
    destination: str | None
    params: dict[str, Any]
    """
    From the folder's params.json; {} without one.
    """
    files: list[File]
    skipped: list[str]
    """
    Files left out, larger than an upload may be.
    """
    restricted: Restricted | None
    """
    The restricted node the folder is in, when the destination is outside it.
    """
    canMove: bool
    """
    Edit access where the folder is.
    """
    canPoint: bool
    """
    Edit access where the folder is.
    """
    experiment: Experiment | None = None
    """
    Only once imported.
    """


class RunRead(BaseModel):
    path: str
    version: str
    """
    The file version read: one of the file's own.
    """
    sha256: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    via: str
    """
    Who read it: "remote" for Claude in the chat, "mcp:<name>" for a tool server.
    """
    readAt: Timestamp
    """
    When it was first read.
    """
    by: Collaborator | None
    """
    The user the agent acted for; null once they are gone.
    """


class ExecutionAuthority(BaseModel):
    """
    session: signed in; storage-token: a chat's token, `via`; pipeline-key: the key, with the places and operations it had then.
    """

    kind: Literal["session", "storage-token", "pipeline-key"]
    via: str | None = None
    key: str | None = None
    places: list[PipelinePlace] | None = None
    operations: list[PipelineOperation] | None = None


class Pipeline(BaseModel):
    id: str
    name: Annotated[str, Field(max_length=200)]
    owner: Collaborator | None
    """
    Who it acts for; null once they are gone.
    """
    createdBy: str | None
    createdAt: Timestamp
    places: list[PipelinePlace] | None
    """
    Null for the whole workspace. Ids only, so nothing the reader can't see is named.
    """
    operations: list[PipelineOperation]
    status: Literal["active", "suspended", "revoked"]
    """
    Suspended while its owner isn't a member of the workspace, until it is handed over.
    While the workspace is archived its keys answer 401 (workspace-archived) whatever
    this says, and only restoring the workspace resumes it.

    """
    revokedAt: Timestamp | None
    keys: list[PipelineKey]


class ExperimentUpload(BaseModel):
    experiment: Experiment
    lineage: list[KnowledgeNode]
    """
    The node it sits on and that node's ancestors, top level first.
    """
    created: list[KnowledgeNode]
    """
    The nodes of the path that didn't exist and were added for it, top level first.
    """
    files: list[FileInfo]


class ChatShare(BaseModel):
    id: str
    """
    The shared copy's id (GET /shared-chats/{id}).
    """
    revision: int
    """
    Goes up with every change to the share.
    """
    version: str
    """
    The copy's fingerprint. Another one than the preview's means the chat changed since.
    """
    createdAt: Timestamp
    updatedAt: Timestamp
    """
    When the copy was last made.
    """
    users: list[ChatSharePerson]
    groups: list[ChatShareGroup]


type SharedChatMessage = SharedChatQuestion | SharedChatAnswer
"""
What was asked, or what Claude answered. Tool arguments and results, thinking and
working notes, attachments, and steps about the owner's memory and past chats are left out.

"""


class PluginInfo(BaseModel):
    id: str
    """
    <source>:<name>, unique among your plugins.
    """
    name: str
    title: str
    """
    What the app shows.
    """
    description: str
    version: str | None
    """
    From plugin.json; a hub skill's installed version.
    """
    source: Literal["builtin", "deployment", "hub", "workspace"]
    skills: list[str]
    """
    Names of its skills, as in GET /skills.
    """
    servers: list[PluginServer]
    workspaceMode: SkillModeOrNull
    """
    Chosen for everyone in the workspace.
    """
    userMode: SkillModeOrNull
    """
    Chosen by you.
    """
    chatMode: SkillModeOrNull
    """
    Chosen for the chat in ?thread=.
    """


class PluginList(BaseModel):
    plugins: list[PluginInfo]


class PluginDetail(BaseModel):
    id: str
    """
    The plugin's id (<source>:<name>).
    """
    plugin: PluginInfo | None
    folder: str | None
    """
    The workspace folder path (plugins/<folder>/), or null for non-workspace plugins.
    """
    manifestFormat: Literal["agent-plugins", "claude-code", "none"]
    """
    agent-plugins (root plugin.json), claude-code (.claude-plugin/plugin.json), or none.
    """
    files: list[SkillContentFile]
    flags: list[ScanFlag]
    proposedFlags: list[ScanFlag]


class RunSkill(BaseModel):
    name: str
    plugin: str | None = None
    """
    The plugin it comes in, as GET /plugins names it (builtin:papers).
    """
    mode: Literal["auto", "manual"]
    """
    auto: Claude may use it and /name runs it; manual: only /name.
    """
    source: SkillSource
    userInvocable: bool
    """
    False: no /name for it.
    """
    needsExecution: bool
    """
    It ships scripts, which run only with SKILL_SCRIPTS=on on this server.
    """
    files: list[RunSkillFile]


class PluginRun(BaseModel):
    skills: list[RunSkill]
    servers: list[RunServer]


class SkillDetail(BaseModel):
    name: str
    skill: SkillInfo | None
    files: list[SkillContentFile]
    flags: list[ScanFlag]
    proposedFlags: list[ScanFlag]
    trial: SkillTrialState | None


class HubServer(BaseModel):
    name: str
    type: Literal["http", "sse"]
    url: str
    access: list[ServerAccess]
    """
    The tokens the plugin asks for it (chatroom.servers in its plugin.json).
    """
    granted: list[ServerAccess] | None
    """
    What a hub admin granted it at this URL; null while it awaits approval.
    """


class ListExperimentsResponse(BaseModel):
    experiments: list[Experiment]


class HandOverExperimentResponse(BaseModel):
    experiment: Experiment | None


class AddExperimentCollaboratorResponse(BaseModel):
    experiment: Experiment | None


class RemoveExperimentCollaboratorResponse(BaseModel):
    experiment: Experiment | None


class ListReadsOfRunResponse(BaseModel):
    reads: list[RunRead]


class GetSharedChatResponse(BaseModel):
    chat: SharedChat
    messages: list[SharedChatMessage]


class ListWorkspaceMembersResponse(BaseModel):
    members: list[WorkspaceMember]


class ListPipelinesResponse(BaseModel):
    pipelines: list[Pipeline]


class CreatePipelineResponse(BaseModel):
    pipeline: Pipeline
    key: NewPipelineKey


class ListPlatformAnnouncementsResponse(BaseModel):
    announcements: list[PlatformAnnouncement]


class PublishAnnouncementResponse(BaseModel):
    announcement: PlatformAnnouncement


class ChangeAnnouncementResponse(BaseModel):
    announcement: PlatformAnnouncement


class TradeMcpTokensResponse(BaseModel):
    tokens: dict[str, Tokens]
    exchanged: ExchangedTokens | None = None


class PlatformWorkspace(BaseModel):
    id: str
    slug: str
    name: str
    status: WorkspaceStatus
    createdAt: Timestamp
    createdBy: PlatformWorkspaceCreator | None
    memberCount: int
    owners: list[PlatformWorkspaceOwner]
    lastActiveAt: Timestamp | None
    """
    The latest audit entry, chat run, file or Experiment change; null if none.
    """
    fullAccessHeld: bool
    """
    Whether a member who signed in within the server's RECOVERY_IDLE_DAYS holds Full
    access on the root, directly or through a group. The screen preselects
    `fullAccess` when not.

    """


class PlatformAdmin(BaseModel):
    """
    A platform admin, by either or both sources: the server's PLATFORM_ADMINS (or the
    local user without login), and being added on the page.

    """

    id: str | None
    """
    Null for a PLATFORM_ADMINS entry that names nobody: no account matches, or several share the email.
    """
    name: str | None
    email: str | None
    lastSeenAt: Timestamp | None
    onServer: bool
    """
    Named on the server; when is not known.
    """
    entry: str | None
    """
    The PLATFORM_ADMINS entry, when it names nobody.
    """
    added: PlatformAdminAdded | None
    """
    When they were added on the page, and by whom; null when they weren't.
    """


class PlatformActivityPage(BaseModel):
    entries: list[PlatformActivityEntry]
    next: str | None
    """
    The next page's `before`; null on the last page.
    """


class Notification(BaseModel):
    id: str
    revision: Annotated[int, Field(ge=1)]
    """
    Goes up with everything added to it; marking it read names it.
    """
    kind: Literal["chat_share", "proposal"]
    """
    What it is about, in the field of the same meaning; the other is null.
    """
    events: Annotated[int, Field(ge=1)]
    """
    How many things happened since the last one was read.
    """
    at: Timestamp
    read: bool
    by: Collaborator | None
    """
    Who did it, the last one when several did; null once their account is gone.
    """
    workspace: NotificationWorkspace
    sharedChat: NotificationChat | None
    proposal: NotificationProposal | None


class Notifications(BaseModel):
    notifications: list[Notification]
    nextCursor: str | None
    unread: Annotated[int, Field(ge=0)]
    """
    How many are unread in all, not only on this page.
    """


class VisibleNode(KnowledgeNode):
    role: RoleOrNull
    """
    The user's role; null for a node shown only because something below it is visible (its fileCount is then 0).
    """
    takenOver: Takeover | None
    """
    On a restricted node the user can open, the latest Owner takeover there; else null.
    """


class Tree(BaseModel):
    types: list[NodeType]
    rootRole: RoleOrNull
    nodes: list[VisibleNode]


class FinishedBy(BaseModel):
    user: Collaborator
    ranAs: ExecutionIdentity
    authorizedBy: ExecutionAuthority


class RunExecution(BaseModel):
    """
    Who started a Run, what it ran as and what authorized it, written by the server when it starts (docs/specs/pipeline-identities.md, decision 11), and who finished it.
    """

    initiatedBy: Collaborator
    ranAs: ExecutionIdentity
    authorizedBy: ExecutionAuthority
    finishedBy: FinishedBy | None = None


class ChatSharePreview(BaseModel):
    title: str | None
    version: str
    messages: list[SharedChatMessage]


class HubDetail(HubListing):
    versions: list[HubVersion]
    version: int
    """
    The version shown.
    """
    skillMd: str
    """
    The file `page` names: a skill's SKILL.md; a plugin's README.md, else its first skill's SKILL.md.
    """
    page: str | None
    """
    That file's path in the version, or null when it has none.
    """
    canModerate: bool
    """
    A hub admin: may verify and dismiss reports.
    """
    canYank: bool
    openReports: list[HubReport] | None
    servers: list[HubServer]
    """
    The MCP servers the version shown brings in its .mcp.json.
    """


class GetChatShareResponse(BaseModel):
    share: ChatShare | None
    preview: ChatSharePreview


class ListPlatformWorkspacesResponse(BaseModel):
    workspaces: list[PlatformWorkspace]


class AddPlatformWorkspaceOwnerResponse(BaseModel):
    workspace: PlatformWorkspace


class PlatformAdmins(BaseModel):
    admins: list[PlatformAdmin]
    managesAdmins: bool
    """
    Whether the caller may add and remove admins.
    """


class Provenance(BaseModel):
    """
    Where it came from, as an experiment's provenance: who started it and when, the caller's chat, model, skill and tools, its inputs, rerunOf {id, run} naming the experiment and run it reran, and `execution` (RunExecution): what it ran as, and what authorized it. A Run from before execution was recorded has none.
    """

    model_config = ConfigDict(
        extra="allow",
    )
    execution: RunExecution | None = None


class Run(BaseModel):
    """
    One execution of an experiment.
    """

    id: str
    experimentId: str
    number: Annotated[int, Field(ge=1)]
    """
    Its place in the experiment: Run 1, Run 2, ...
    """
    label: Annotated[str, Field(max_length=200)]
    params: dict[str, Any]
    """
    The parameters it ran with.
    """
    results: dict[str, Any]
    state: RunState
    provenance: Provenance
    """
    Where it came from, as an experiment's provenance: who started it and when, the caller's chat, model, skill and tools, its inputs, rerunOf {id, run} naming the experiment and run it reran, and `execution` (RunExecution): what it ran as, and what authorized it. A Run from before execution was recorded has none.
    """
    startedBy: Collaborator | None
    """
    Who started it; null once they are gone.
    """
    startedAt: Timestamp
    finishedAt: Timestamp | None
    fileCount: Annotated[int | None, Field(ge=0)]
    """
    Files in its record; null while it runs.
    """
    recordTaken: RunRecordTaken
    archived: bool
    archivedAt: Timestamp | None
    record: list[RunFile] | None = None
    """
    Only on one run (GET /runs/{id} and the routes that change one); null while it runs.
    """
    deletedAt: Timestamp | None = None
    """
    Only on a deleted run.
    """
    deletedBy: Collaborator | None = None
    """
    Only on a deleted run, who deleted it; null once they are gone.
    """


class ComparedRun(Run):
    experiment: RunExperiment


class ListExperimentRunsResponse(BaseModel):
    runs: list[Run]


class CompareRunsResponse(BaseModel):
    runs: list[ComparedRun]
