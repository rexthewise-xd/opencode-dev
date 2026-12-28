import {
  getAgentCapability,
  pathDenialForAgent,
  scopedFilesForAgent,
} from "./agent-capabilities"
import { assignmentHoldsFiles, type WorkerRegistry } from "./worker-registry-core"

export interface WorkPackageInput {
  assignment_id: string
  target_agent: string
  objective: string
  slice_id: string
  input_paths?: string[]
  writable_paths?: string[]
  expected_outputs: string[]
  acceptance_criteria: string[]
  verification_agent: string
  depends_on?: string[]
  max_attempts?: number
}

export interface WorkPackageContext {
  activeSliceId: string
  filesByScope: Record<string, string[]>
  registry: WorkerRegistry
}

export interface ValidatedWorkPackage {
  status: "ready_for_dispatch"
  assignment_id: string
  target_agent: string
  objective: string
  slice_id: string
  input_paths: string[]
  writable_paths: string[]
  expected_outputs: string[]
  acceptance_criteria: string[]
  verification_agent: string
  depends_on: string[]
  max_attempts: number
  preflight: {
    capability_registered: true
    target_scope_valid: true
    slice_valid: true
    inputs_valid: true
    write_paths_unclaimed: true
    verifier_valid: true
  }
  dispatch_instructions: string[]
}

function exactPath(value: string, label: string): string {
  const path = String(value ?? "").trim().replace(/\\/g, "/")
  if (!path || path.startsWith("/") || /^[a-zA-Z]:\//.test(path)
    || path.includes("*") || path.includes("?")
    || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(label + " must be a normalized, exact workspace-relative path: '" + value + "'")
  }
  return path
}

function nonEmptyText(value: string, label: string, maxLength: number): string {
  const text = String(value ?? "").trim()
  if (!text) throw new Error(label + " is required")
  if (text.length > maxLength) throw new Error(label + " exceeds " + maxLength + " characters")
  return text
}

function uniqueTextList(values: string[] | undefined, label: string, min: number, max: number): string[] {
  if (!Array.isArray(values) || values.length < min || values.length > max) {
    throw new Error(label + " must contain between " + min + " and " + max + " entries")
  }
  const result = values.map((value, index) => nonEmptyText(value, label + "[" + index + "]", 1_000))
  if (new Set(result).size !== result.length) throw new Error(label + " contains duplicate entries")
  return result
}

export function validateWorkPackage(
  input: WorkPackageInput,
  context: WorkPackageContext,
): ValidatedWorkPackage {
  const assignmentID = nonEmptyText(input.assignment_id, "assignment_id", 120)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(assignmentID)) {
    throw new Error("assignment_id contains unsupported characters")
  }
  const targetAgent = nonEmptyText(input.target_agent, "target_agent", 80).toLowerCase()
  const capability = getAgentCapability(targetAgent)
  if (!capability) throw new Error("target agent '" + targetAgent + "' is not registered in the capability catalog")
  if (capability.mayDelegate) throw new Error("'" + targetAgent + "' is a coordination role, not a dispatch target")

  const objective = nonEmptyText(input.objective, "objective", 2_000)
  const sliceID = nonEmptyText(input.slice_id, "slice_id", 120)
  if (sliceID !== context.activeSliceId) {
    throw new Error("slice mismatch: requested '" + sliceID + "', active slice is '" + context.activeSliceId + "'")
  }

  const inputPaths = [...new Set((input.input_paths ?? []).map((value) => exactPath(value, "input_path")))]
  if (inputPaths.length !== (input.input_paths ?? []).length) throw new Error("input_paths contains duplicate paths")

  const writablePaths = [...new Set((input.writable_paths ?? []).map((value) => exactPath(value, "writable_path")))]
  if (writablePaths.length !== (input.writable_paths ?? []).length) throw new Error("writable_paths contains duplicate paths")

  if (capability.sliceScopes.length && writablePaths.length === 0) {
    throw new Error("writer agent '" + targetAgent + "' requires at least one exact writable path")
  }
  if (!capability.sliceScopes.length && writablePaths.length > 0) {
    throw new Error("read-only agent '" + targetAgent + "' cannot receive writable paths")
  }

  const allowedPaths = new Set(scopedFilesForAgent(targetAgent, context.filesByScope))
  for (const path of writablePaths) {
    const denial = pathDenialForAgent(targetAgent, path)
    if (denial) throw new Error("writable path '" + path + "' is denied by the central path policy: " + denial)
    if (!allowedPaths.has(path)) {
      throw new Error("writable path '" + path + "' is outside '" + targetAgent + "' declared slice scopes")
    }
  }

  if (context.registry.assignments.some((assignment) => assignment.assignment_id === assignmentID)) {
    throw new Error("assignment_id '" + assignmentID + "' has already been registered")
  }
  const activeWorkerAssignment = context.registry.workers.find((worker) =>
    worker.status === "active" && worker.assignment_id === assignmentID,
  )
  if (activeWorkerAssignment) {
    throw new Error("assignment_id '" + assignmentID + "' is already active in session " + activeWorkerAssignment.session_id)
  }

  const assignmentConflicts = context.registry.assignments.filter((assignment) =>
    assignmentHoldsFiles(assignment)
      && assignment.writable_paths.some((path) => writablePaths.includes(path)),
  )
  if (assignmentConflicts.length) {
    const details = assignmentConflicts.flatMap((assignment) =>
      assignment.writable_paths.filter((path) => writablePaths.includes(path))
        .map((path) => path + " reserved by assignment " + assignment.assignment_id),
    )
    throw new Error("writable path conflicts with a registered assignment: " + details.join("; "))
  }

  for (const path of writablePaths) {
    const owner = context.registry.workers.find((worker) =>
      worker.status === "active" && worker.owned_files.includes(path),
    )
    if (owner) {
      throw new Error("writable path '" + path + "' is already reserved by " + owner.agent + ":" + owner.session_id)
    }
  }

  const expectedOutputs = uniqueTextList(input.expected_outputs, "expected_outputs", 1, 12)
  const acceptanceCriteria = uniqueTextList(input.acceptance_criteria, "acceptance_criteria", 1, 16)
  const verificationAgent = nonEmptyText(input.verification_agent, "verification_agent", 80).toLowerCase()
  const verifierCapability = getAgentCapability(verificationAgent)
  if (!verifierCapability?.canVerify) {
    throw new Error("verification agent '" + verificationAgent + "' is not declared as a verifier or reviewer")
  }
  if (verificationAgent === targetAgent) {
    throw new Error("verification_agent must be separate from the implementation agent")
  }

  const dependsOn = [...new Set((input.depends_on ?? []).map((value) => nonEmptyText(value, "depends_on", 120)))]
  if (dependsOn.length !== (input.depends_on ?? []).length) throw new Error("depends_on contains duplicate entries")
  if (dependsOn.includes(assignmentID)) throw new Error("assignment '" + assignmentID + "' cannot depend on itself")
  for (const dependency of dependsOn) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(dependency)) throw new Error("depends_on contains an unsupported assignment id: '" + dependency + "'")
    if (!context.registry.assignments.some((assignment) => assignment.assignment_id === dependency)) {
      throw new Error("depends_on references unknown assignment '" + dependency + "'")
    }
  }
  const maxAttempts = input.max_attempts ?? 3
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new Error("max_attempts must be an integer between 1 and 10")
  }
  // Validate the combined dependency graph (existing packages plus this one).
  const graph = [
    ...context.registry.assignments.map((assignment) => ({ task_id: assignment.assignment_id, depends_on: assignment.depends_on ?? [] })),
    { task_id: assignmentID, depends_on: dependsOn },
  ]
  const ids = new Set<string>()
  for (const spec of graph) {
    if (ids.has(spec.task_id)) throw new Error("duplicate task id '" + spec.task_id + "'")
    ids.add(spec.task_id)
  }
  for (const spec of graph) {
    for (const dependency of spec.depends_on) {
      if (dependency === spec.task_id) throw new Error("task '" + spec.task_id + "' depends on itself")
      if (!ids.has(dependency)) throw new Error("task '" + spec.task_id + "' depends on unknown task '" + dependency + "'")
    }
  }
  const color = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0
    if (state === 1) throw new Error("dependency cycle detected through '" + id + "'")
    if (state === 2) return
    color.set(id, 1)
    for (const dependency of graph.find((spec) => spec.task_id === id)?.depends_on ?? []) visit(dependency)
    color.set(id, 2)
  }
  for (const spec of graph) visit(spec.task_id)

  return {
    status: "ready_for_dispatch",
    assignment_id: assignmentID,
    target_agent: targetAgent,
    objective,
    slice_id: sliceID,
    input_paths: inputPaths,
    writable_paths: writablePaths,
    expected_outputs: expectedOutputs,
    acceptance_criteria: acceptanceCriteria,
    verification_agent: verificationAgent,
    depends_on: dependsOn,
    max_attempts: maxAttempts,
    preflight: {
      capability_registered: true,
      target_scope_valid: true,
      slice_valid: true,
      inputs_valid: true,
      write_paths_unowned: true,
      verifier_valid: true,
    },
    dispatch_instructions: [
      "Dispatch only the named target_agent and include this complete work-package contract.",
      "Do not add files, tools, commands or deliverables that are not declared here.",
      "Before the first mutation, the worker must call harness_claim with this assignment_id, slice_id and exact writable_paths.",
      "A permission denial, missing tool, ownership conflict or failed precondition is BLOCKED and must be escalated; do not invent a workaround.",
      "Before ending successfully, persist a compact result with harness_submit_result: summary, actual changed paths, decisions, blockers and checks run.",
      "Return a compact handoff; the assigned Verifier/Reviewer must independently verify and record PASS before the package releases its paths.",
    ],
  }
}
