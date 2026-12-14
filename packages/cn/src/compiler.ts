// The cn compiler: turns a tailwind-merge–shaped config into the flat packed
// tables the engine consumes. Two outputs from one pipeline:
//
//   compileToTables(config)  → in-memory Tables (runtime custom configs)
//   compileToSource(config)  → packed ES module source (CLI / checked-in tables)
//
// Config definitions accept three value forms interchangeably:
//   - plain strings / nested objects (as in tailwind-merge configs)
//   - marker objects {$v: 'isNumber'} (validator) and {$t: 'spacing'} (theme
//     scale) — the JSON-safe form used by the vendored default config
//   - functions: tailwind-merge theme getters (fn.isThemeGetter) and validator
//     predicates (any other function; compiled as custom validators)

import type { Tables, ValidatorImpls } from "./types.js"
import * as refValidators from "./validators.js"

export type ClassGroupDef =
  | string
  | { $v: string }
  | { $t: string }
  | ((value: string) => boolean)
  | { [key: string]: readonly ClassGroupDef[] }

export interface CnConfig {
  theme: Record<string, ClassGroupDef[]>
  classGroups: Record<string, ClassGroupDef[]>
  conflictingClassGroups: Record<string, readonly string[]>
  conflictingClassGroupModifiers: Record<string, readonly string[]>
  orderSensitiveModifiers: string[]
  postfixLookupClassGroups?: readonly string[]
  prefix?: string
}

// Open `string` ids keep the plain `Record<string, V>` shape; a literal union
// (from the createCn / extendTailwindMerge generics) narrows to known keys.
type GroupRecord<K extends string, V> = string extends K
  ? Record<string, V>
  : { [P in K]?: V }

type ConfigExtensionGroups<
  ClassGroupIds extends string,
  ThemeGroupIds extends string,
> = {
  theme: GroupRecord<ThemeGroupIds, readonly ClassGroupDef[]>
  classGroups: GroupRecord<ClassGroupIds, readonly ClassGroupDef[]>
  conflictingClassGroups: GroupRecord<ClassGroupIds, readonly ClassGroupIds[]>
  conflictingClassGroupModifiers: GroupRecord<
    ClassGroupIds,
    readonly ClassGroupIds[]
  >
  orderSensitiveModifiers: readonly string[]
}

/**
 * tailwind-merge–style config extension. The id parameters default to
 * `string` (any id accepted); pass literal unions to type-check group ids.
 */
export interface ConfigExtension<
  ClassGroupIds extends string = string,
  ThemeGroupIds extends string = string,
> {
  prefix?: string
  cacheSize?: number
  override?: Partial<ConfigExtensionGroups<ClassGroupIds, ThemeGroupIds>>
  extend?: Partial<ConfigExtensionGroups<ClassGroupIds, ThemeGroupIds>>
}

/**
 * Accepted config input: an `{ extend, override, prefix }` extension, a
 * `(defaultConfig) => config` transform, or a complete config. Lives here
 * (not in config.ts) so the `index` entry can re-export it without pulling
 * config.ts into a shared declaration chunk that collides with the
 * `cn/config` entry's own d.ts filename.
 */
export type CreateCnInput<
  ClassGroupIds extends string = string,
  ThemeGroupIds extends string = string,
> =
  | ConfigExtension<ClassGroupIds, ThemeGroupIds>
  | ((config: CnConfig) => CnConfig)
  | CnConfig

const isMarker = (def: object, key: string): boolean => {
  const keys = Object.keys(def)
  return (
    keys.length === 1 &&
    keys[0] === key &&
    typeof (def as never)[key] === "string"
  )
}
const isThemeGetterFn = (
  fn: unknown
): fn is ((theme: object) => ClassGroupDef[]) & { isThemeGetter: true } =>
  typeof fn === "function" &&
  (fn as { isThemeGetter?: boolean }).isThemeGetter === true

// ---------------------------------------------------------------------------
// mergeConfigs — extend/override semantics matching tailwind-merge
// ---------------------------------------------------------------------------

const cloneConfig = (config: CnConfig): CnConfig => ({
  ...config,
  theme: { ...config.theme },
  classGroups: { ...config.classGroups },
  conflictingClassGroups: { ...config.conflictingClassGroups },
  conflictingClassGroupModifiers: { ...config.conflictingClassGroupModifiers },
  orderSensitiveModifiers: [...config.orderSensitiveModifiers],
  postfixLookupClassGroups: [...(config.postfixLookupClassGroups ?? [])],
})

export const mergeConfigs = (
  base: CnConfig,
  extension: ConfigExtension
): CnConfig => {
  const config = cloneConfig(base)
  if (extension.prefix !== undefined) config.prefix = extension.prefix

  const overrideProps = <V>(
    target: Record<string, V>,
    src?: Record<string, V>
  ) => {
    if (!src) return
    for (const key in src) {
      if (src[key] !== undefined) target[key] = src[key]
    }
  }
  const ov = extension.override
  if (ov) {
    if (ov.orderSensitiveModifiers)
      config.orderSensitiveModifiers = [...ov.orderSensitiveModifiers]
    overrideProps(config.theme, ov.theme)
    overrideProps(config.classGroups, ov.classGroups)
    overrideProps(config.conflictingClassGroups, ov.conflictingClassGroups)
    overrideProps(
      config.conflictingClassGroupModifiers,
      ov.conflictingClassGroupModifiers
    )
  }

  const extendArrays = <V>(
    target: Record<string, readonly V[]>,
    src?: Record<string, readonly V[]>
  ) => {
    if (!src) return
    for (const key in src) {
      const add = src[key]
      if (add) target[key] = (target[key] ?? []).concat(add)
    }
  }
  const ex = extension.extend
  if (ex) {
    if (ex.orderSensitiveModifiers) {
      config.orderSensitiveModifiers = [
        ...config.orderSensitiveModifiers,
        ...ex.orderSensitiveModifiers,
      ]
    }
    extendArrays(config.theme, ex.theme)
    extendArrays(config.classGroups, ex.classGroups)
    extendArrays(config.conflictingClassGroups, ex.conflictingClassGroups)
    extendArrays(
      config.conflictingClassGroupModifiers,
      ex.conflictingClassGroupModifiers
    )
  }
  return config
}

// ---------------------------------------------------------------------------
// validator resolution
// ---------------------------------------------------------------------------

// span-opcode ids — must mirror the engine's runValidator switch
const OPS: Record<string, number> = {
  isAny: 0,
  isAnyNonArbitrary: 1,
  isArbitraryValue: 2,
  isArbitraryVariable: 3,
  isFraction: 4,
  isNumber: 5,
  isInteger: 6,
  isPercent: 7,
  isTshirtSize: 8,
  isNamedContainerQuery: 9,
  isArbitraryLength: 10,
  isArbitraryNumber: 11,
  isArbitraryWeight: 12,
  isArbitraryFamilyName: 13,
  isArbitraryPosition: 14,
  isArbitrarySize: 15,
  isArbitraryImage: 16,
  isArbitraryShadow: 17,
  isArbitraryVariableLength: 18,
  isArbitraryVariableFamilyName: 19,
  isArbitraryVariablePosition: 20,
  isArbitraryVariableSize: 21,
  isArbitraryVariableImage: 22,
  isArbitraryVariableShadow: 23,
  isArbitraryVariableWeight: 24,
  isArbitraryMaskPosition: 25,
  isArbitraryVariableMaskPosition: 26,
}
const CUSTOM_OP_BASE = 27

interface ValidatorRegistry {
  /** ordered unique validator names (opcode names or generated custom names) */
  names: string[]
  idByName: Map<string, number>
  /** custom validator implementations, keyed by generated name */
  impls: ValidatorImpls
  fnName: Map<(value: string) => boolean, string>
  /** name → plain-string predicate, for the compiler's own classifier */
  classifierFns: Map<string, (value: string) => boolean>
}

const newRegistry = (): ValidatorRegistry => ({
  names: [],
  idByName: new Map(),
  impls: {},
  fnName: new Map(),
  classifierFns: new Map(),
})

const validatorIdFor = (
  reg: ValidatorRegistry,
  name: string,
  impl: (value: string) => boolean
): number => {
  let id = reg.idByName.get(name)
  if (id === undefined) {
    id = reg.names.length
    reg.names.push(name)
    reg.idByName.set(name, id)
    reg.classifierFns.set(name, impl)
  }
  return id
}

const resolveValidator = (
  reg: ValidatorRegistry,
  def: { $v: string } | ((value: string) => boolean)
): number => {
  if (typeof def === "function") {
    let name = reg.fnName.get(def)
    if (name === undefined) {
      name = "$c" + reg.fnName.size
      reg.fnName.set(def, name)
      reg.impls[name] = def
    }
    return validatorIdFor(reg, name, def)
  }
  const name = def.$v
  const ref = (
    refValidators as unknown as Record<string, (value: string) => boolean>
  )[name]
  if (OPS[name] === undefined || !ref)
    throw new Error(`cn: unknown validator "${name}"`)
  return validatorIdFor(reg, name, ref)
}

// ---------------------------------------------------------------------------
// part-trie construction (mirrors tailwind-merge's createClassMap)
// ---------------------------------------------------------------------------

interface PartNode {
  nextPart: Map<string, PartNode>
  validators: { validatorId: number; groupId: number }[] | null
  classGroupId: number
  lit: { tail: string; gid: number }[]
}
const newPartNode = (): PartNode => ({
  nextPart: new Map(),
  validators: null,
  classGroupId: -1,
  lit: [],
})

const expandTheme = (config: CnConfig, key: string): readonly ClassGroupDef[] =>
  config.theme[key] ?? []

const buildPartTrie = (
  config: CnConfig,
  reg: ValidatorRegistry,
  groupId: (name: string) => number
): PartNode => {
  const root = newPartNode()
  const getPart = (node: PartNode, path: string): PartNode => {
    for (const part of path.split("-")) {
      let next = node.nextPart.get(part)
      if (!next) {
        next = newPartNode()
        node.nextPart.set(part, next)
      }
      node = next
    }
    return node
  }
  const process = (def: ClassGroupDef, node: PartNode, gid: number): void => {
    if (typeof def === "string") {
      const target = def === "" ? node : getPart(node, def)
      target.classGroupId = gid
      return
    }
    if (typeof def === "function") {
      if (isThemeGetterFn(def)) {
        for (const inner of def(config.theme)) process(inner, node, gid)
        return
      }
      ;(node.validators ??= []).push({
        validatorId: resolveValidator(reg, def),
        groupId: gid,
      })
      return
    }
    if (isMarker(def, "$t")) {
      for (const inner of expandTheme(config, (def as { $t: string }).$t))
        process(inner, node, gid)
      return
    }
    if (isMarker(def, "$v")) {
      ;(node.validators ??= []).push({
        validatorId: resolveValidator(reg, def as { $v: string }),
        groupId: gid,
      })
      return
    }
    for (const [key, value] of Object.entries(
      def as { [key: string]: readonly ClassGroupDef[] }
    )) {
      const child = getPart(node, key)
      for (const inner of value) process(inner, child, gid)
    }
  }
  for (const [name, group] of Object.entries(config.classGroups)) {
    const gid = groupId(name)
    for (const def of group) process(def, root, gid)
  }
  return root
}

// ---------------------------------------------------------------------------
// subsetting — classify a corpus against the full config, drop unused groups
// ---------------------------------------------------------------------------

export interface SubsetResult {
  config: CnConfig
  usedGroups: number
  totalGroups: number
}

export const subsetConfig = (
  base: CnConfig,
  tokens: Iterable<string>
): SubsetResult => {
  const config = cloneConfig(base)
  const reg = newRegistry()
  const groupNames: string[] = []
  const idByName = new Map<string, number>()
  const gidOf = (name: string) => {
    let id = idByName.get(name)
    if (id === undefined) {
      id = groupNames.length
      groupNames.push(name)
      idByName.set(name, id)
    }
    return id
  }
  const root = buildPartTrie(config, reg, gidOf)

  const walk = (parts: string[], idx: number, node: PartNode): number => {
    if (idx === parts.length) return node.classGroupId
    const next = node.nextPart.get(parts[idx]!)
    if (next) {
      const r = walk(parts, idx + 1, next)
      if (r >= 0) return r
    }
    // lifted-literal check is unnecessary here: subsetting runs before lifting
    if (!node.validators) return -1
    const rest = parts.slice(idx).join("-")
    for (const { validatorId, groupId } of node.validators) {
      const fn = reg.classifierFns.get(reg.names[validatorId]!)!
      if (fn(rest)) return groupId
    }
    return -1
  }
  const classify = (bareBase: string): number => {
    if (bareBase.startsWith("[") && bareBase.endsWith("]")) return -1 // arbitrary property: dynamic group
    const parts = bareBase.split("-")
    return walk(parts, parts[0] === "" && parts.length > 1 ? 1 : 0, root)
  }

  const prefix = config.prefix ? config.prefix + ":" : null
  const used = new Set<string>()
  for (let token of tokens) {
    if (!token) continue
    if (prefix) {
      if (!token.startsWith(prefix)) continue
      token = token.slice(prefix.length)
    }
    let dB = 0
    let dP = 0
    let lastColon = -1
    let lastSlash = -1
    for (let i = 0; i < token.length; i++) {
      const c = token[i]
      if (dB === 0 && dP === 0) {
        if (c === ":") lastColon = i
        else if (c === "/") lastSlash = i
      }
      if (c === "[") dB++
      else if (c === "]") dB--
      else if (c === "(") dP++
      else if (c === ")") dP--
      else if (c === "\\") i++
      else if (c === '"' || c === "'") {
        while (++i < token.length && token[i] !== c) if (token[i] === "\\") i++
      }
    }
    let bare = token.slice(lastColon + 1)
    if (bare.endsWith("!")) bare = bare.slice(0, -1)
    else if (bare.startsWith("!")) bare = bare.slice(1)
    const candidates =
      lastSlash > lastColon
        ? [bare, token.slice(lastColon + 1, lastSlash).replace(/^!/, "")]
        : [bare]
    for (const cand of candidates) {
      const g = classify(cand)
      if (g >= 0) used.add(groupNames[g]!)
    }
  }

  const totalGroups = Object.keys(config.classGroups).length
  for (const key of Object.keys(config.classGroups)) {
    if (!used.has(key)) delete config.classGroups[key]
  }
  for (const key of Object.keys(config.conflictingClassGroups)) {
    if (!used.has(key)) delete config.conflictingClassGroups[key]
  }
  for (const key of Object.keys(config.conflictingClassGroupModifiers)) {
    if (!used.has(key)) delete config.conflictingClassGroupModifiers[key]
  }
  return { config, usedGroups: used.size, totalGroups }
}

// ---------------------------------------------------------------------------
// the compile pipeline: part-trie → lift → char-trie → radix → flat model
// ---------------------------------------------------------------------------

interface CompiledModel {
  G: number
  customNames: string[]
  impls: ValidatorImpls
  edgeCounts: Int32Array
  edgeLabelLen: Int32Array
  labelText: string
  edgeTargetActual: number[]
  nodeGroup: Int32Array
  nodeVlist: Int32Array
  nodeCount: number
  totalEdges: number
  patCounts: number[]
  patOps: number[]
  listPat: number[]
  vlistGroup: Int32Array
  litEntries: { anchor: number; tail: string; gid: number }[]
  sets: string[][]
  attachments: { anchor: number; gid: number; set: number }[]
  uniqueTailCount: number
  adjGid: number[]
  adjCnt: number[]
  adjTgt: number[]
  patGid: number[]
  patTgt: number[]
  postfixLookup: number[]
  orderSensitiveModifiers: string
  prefix?: string
}

export const compileModel = (config: CnConfig): CompiledModel => {
  const reg = newRegistry()
  const groupNames: string[] = []
  const groupIdByName = new Map<string, number>()
  const groupId = (name: string): number => {
    let id = groupIdByName.get(name)
    if (id === undefined) {
      id = groupNames.length
      groupNames.push(name)
      groupIdByName.set(name, id)
    }
    return id
  }

  const partRoot = buildPartTrie(config, reg, groupId)

  // ---- subtree literal lifting ----
  const isLiftable = (node: PartNode): boolean => {
    if (node.validators) return false
    for (const child of node.nextPart.values())
      if (!isLiftable(child)) return false
    return true
  }
  const collectLifted = (
    node: PartNode,
    prefix: string,
    out: { tail: string; gid: number }[]
  ) => {
    if (node.classGroupId >= 0)
      out.push({ tail: prefix, gid: node.classGroupId })
    for (const [part, child] of node.nextPart)
      collectLifted(child, prefix + "-" + part, out)
  }
  const pruneNode = (node: PartNode) => {
    for (const [part, child] of [...node.nextPart]) {
      if (isLiftable(child)) {
        collectLifted(child, part, node.lit)
        node.nextPart.delete(part)
      } else {
        pruneNode(child)
      }
    }
  }
  pruneNode(partRoot)

  // ---- flatten pruned part-trie → char-level trie ----
  interface CharNode {
    edges: Map<number, number>
    groupId: number
    vlist: number
  }
  const charNodes: CharNode[] = [{ edges: new Map(), groupId: -1, vlist: -1 }]
  const newCharNode = (): number => {
    charNodes.push({ edges: new Map(), groupId: -1, vlist: -1 })
    return charNodes.length - 1
  }
  const vlists: [number, number][][] = []
  const vlistIndex = new Map<string, number>()
  const internVlist = (
    list: { validatorId: number; groupId: number }[]
  ): number => {
    const key = list.map((e) => e.validatorId + ":" + e.groupId).join(",")
    let idx = vlistIndex.get(key)
    if (idx === undefined) {
      idx = vlists.length
      vlists.push(list.map((e) => [e.validatorId, e.groupId]))
      vlistIndex.set(key, idx)
    }
    return idx
  }
  const insertChars = (fromIdx: number, str: string): number => {
    let cur = fromIdx
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i)
      let next = charNodes[cur]!.edges.get(c)
      if (next === undefined) {
        next = newCharNode()
        charNodes[cur]!.edges.set(c, next)
      }
      cur = next
    }
    return cur
  }
  const DASH = 45
  const litEntries: { anchor: number; tail: string; gid: number }[] = []
  const flatten = (partNode: PartNode, charIdx: number, isRoot: boolean) => {
    if (partNode.classGroupId >= 0)
      charNodes[charIdx]!.groupId = partNode.classGroupId
    if (partNode.validators)
      charNodes[charIdx]!.vlist = internVlist(partNode.validators)
    for (const { tail, gid } of partNode.lit)
      litEntries.push({ anchor: charIdx, tail, gid })
    for (const [part, child] of partNode.nextPart) {
      let entry = charIdx
      if (!isRoot) {
        let dashNode = charNodes[charIdx]!.edges.get(DASH)
        if (dashNode === undefined) {
          dashNode = newCharNode()
          charNodes[charIdx]!.edges.set(DASH, dashNode)
        }
        entry = dashNode
      }
      const childIdx = insertChars(entry, part)
      flatten(child, childIdx, false)
    }
  }
  flatten(partRoot, 0, true)

  // ---- radix-collapse chains ----
  const litAnchorSet = new Set(litEntries.map((e) => e.anchor))
  const annotated = (i: number): boolean =>
    charNodes[i]!.groupId >= 0 ||
    charNodes[i]!.vlist >= 0 ||
    litAnchorSet.has(i)

  interface RadixNode {
    edges: { label: string; oldTarget: number }[]
    groupId: number
    vlist: number
  }
  const oldToNew = new Map<number, number>()
  const radixNodes: RadixNode[] = []
  const buildRadix = (oldId: number): number => {
    const newId = radixNodes.length
    oldToNew.set(oldId, newId)
    const n: RadixNode = {
      edges: [],
      groupId: charNodes[oldId]!.groupId,
      vlist: charNodes[oldId]!.vlist,
    }
    radixNodes.push(n)
    const sorted = [...charNodes[oldId]!.edges.entries()].sort(
      (a, b) => a[0] - b[0]
    )
    for (const [c, t0] of sorted) {
      let label = String.fromCharCode(c)
      let t = t0
      while (charNodes[t]!.edges.size === 1 && !annotated(t)) {
        const [[c2, t2]] = charNodes[t]!.edges.entries() as unknown as [
          [number, number],
        ]
        label += String.fromCharCode(c2)
        t = t2
      }
      n.edges.push({ label, oldTarget: t })
    }
    for (const e of n.edges) buildRadix(e.oldTarget)
    return newId
  }
  buildRadix(0)
  const nodeCount = radixNodes.length
  let totalEdges = 0
  for (const n of radixNodes) totalEdges += n.edges.length

  const edgeCounts = new Int32Array(nodeCount)
  const edgeLabelLen = new Int32Array(totalEdges)
  let labelText = ""
  const nodeGroup = new Int32Array(nodeCount)
  const nodeVlist = new Int32Array(nodeCount)
  const edgeTargetActual: number[] = []
  {
    let e = 0
    for (let i = 0; i < nodeCount; i++) {
      const n = radixNodes[i]!
      edgeCounts[i] = n.edges.length
      for (const edge of n.edges) {
        edgeLabelLen[e] = edge.label.length
        labelText += edge.label
        edgeTargetActual.push(oldToNew.get(edge.oldTarget)!)
        e++
      }
      nodeGroup[i] = n.groupId
      nodeVlist[i] = n.vlist
    }
  }
  // verify: pre-order tree ⇒ targets derivable from edge counts alone
  {
    const sizes = new Int32Array(nodeCount)
    for (let i = nodeCount - 1; i >= 0; i--) {
      let s = 1
      let c = i + 1
      for (let k = 0; k < edgeCounts[i]!; k++) {
        s += sizes[c]!
        c += sizes[c]!
      }
      sizes[i] = s
    }
    let e = 0
    for (let i = 0; i < nodeCount; i++) {
      let c = i + 1
      for (let k = 0; k < edgeCounts[i]!; k++) {
        if (c !== edgeTargetActual[e])
          throw new Error(`cn compiler: edge target mismatch at ${e}`)
        c += sizes[c]!
        e++
      }
    }
  }
  // remap lit anchors to radix node ids
  for (const en of litEntries) en.anchor = oldToNew.get(en.anchor)!

  // reorder vlist ids by first use in node order (ascending sparse stream)
  {
    const newId = new Int32Array(vlists.length).fill(-1)
    const order: [number, number][][] = []
    for (let i = 0; i < nodeCount; i++) {
      const v = nodeVlist[i]!
      if (v >= 0) {
        if (newId[v] === -1) {
          newId[v] = order.length
          order.push(vlists[v]!)
        }
        nodeVlist[i] = newId[v]!
      }
    }
    vlists.length = 0
    vlists.push(...order)
  }

  let totalV = 0
  for (const l of vlists) totalV += l.length
  const vlistValidator = new Int32Array(totalV)
  const vlistGroup = new Int32Array(totalV)
  {
    let v = 0
    for (const l of vlists)
      for (const [vid, gid] of l) {
        vlistValidator[v] = vid
        vlistGroup[v] = gid
        v++
      }
  }

  // ---- literal entries → tail sets + attachments ----
  litEntries.sort(
    (a, b) => a.anchor - b.anchor || a.gid - b.gid || (a.tail < b.tail ? -1 : 1)
  )
  interface Attachment {
    anchor: number
    gid: number
    tails: string[]
    set: number
  }
  const attachments: Attachment[] = []
  for (const e of litEntries) {
    const last = attachments[attachments.length - 1]
    if (last && last.anchor === e.anchor && last.gid === e.gid)
      last.tails.push(e.tail)
    else
      attachments.push({
        anchor: e.anchor,
        gid: e.gid,
        tails: [e.tail],
        set: -1,
      })
  }
  const setIndex = new Map<string, number>()
  const sets: string[][] = []
  for (const a of attachments) {
    const key = a.tails.join(" ")
    let s = setIndex.get(key)
    if (s === undefined) {
      s = sets.length
      setIndex.set(key, s)
      sets.push(a.tails)
    }
    a.set = s
  }
  for (const s of sets.flat()) {
    if (s.includes("|") || s.includes(" "))
      throw new Error("cn compiler: tail contains delimiter: " + s)
  }
  const uniqueTailCount = new Set(sets.flat()).size
  attachments.sort((x, y) => x.anchor - y.anchor || x.set - y.set)

  // ---- renumber group ids by first emission ----
  for (const targets of Object.values(config.conflictingClassGroups))
    for (const n of targets) groupId(n)
  for (const targets of Object.values(config.conflictingClassGroupModifiers))
    for (const n of targets) groupId(n)
  for (const n of config.postfixLookupClassGroups ?? []) groupId(n)
  const G = groupNames.length
  const remap = new Int32Array(G).fill(-1)
  let nextNewGid = 0
  const renum = (old: number): number => {
    if (remap[old] === -1) remap[old] = nextNewGid++
    return remap[old]!
  }
  for (let i = 0; i < vlistGroup.length; i++)
    vlistGroup[i] = renum(vlistGroup[i]!)
  for (const a of attachments) a.gid = renum(a.gid)
  for (let i = 0; i < nodeGroup.length; i++)
    if (nodeGroup[i]! >= 0) nodeGroup[i] = renum(nodeGroup[i]!)
  for (let g = 0; g < G; g++) if (remap[g] === -1) remap[g] = nextNewGid++
  const newGroupName: string[] = new Array(G)
  for (let g = 0; g < G; g++) newGroupName[remap[g]!] = groupNames[g]!
  // litEntries carry pre-renumber gids; rebuild them from attachments below

  // ---- conflict adjacency ----
  const adjGid: number[] = []
  const adjCnt: number[] = []
  const adjTgt: number[] = []
  const patGid: number[] = []
  const patTgt: number[] = []
  for (let ng = 0; ng < G; ng++) {
    const name = newGroupName[ng]!
    const base = (config.conflictingClassGroups[name] ?? []).map(
      (n) => remap[groupIdByName.get(n)!]!
    )
    const mod = (config.conflictingClassGroupModifiers[name] ?? []).map(
      (n) => remap[groupIdByName.get(n)!]!
    )
    if (base.length) {
      adjGid.push(ng)
      adjCnt.push(base.length)
      adjTgt.push(...base)
    }
    for (const m2 of mod) {
      patGid.push(ng)
      patTgt.push(m2)
    }
  }
  const postfixLookup = (config.postfixLookupClassGroups ?? []).map(
    (n) => remap[groupIdByName.get(n)!]!
  )

  // ---- validator opcodes ----
  const customNames: string[] = []
  const vlistOp = new Int32Array(vlistValidator.length)
  for (let i = 0; i < vlistValidator.length; i++) {
    const name = reg.names[vlistValidator[i]!]!
    const op = OPS[name]
    if (op !== undefined) vlistOp[i] = op
    else {
      let ci = customNames.indexOf(name)
      if (ci === -1) {
        ci = customNames.length
        customNames.push(name)
      }
      vlistOp[i] = CUSTOM_OP_BASE + ci
    }
  }
  // factor op sequences into patterns
  const patIndex = new Map<string, number>()
  const patCounts: number[] = []
  const patOps: number[] = []
  const listPat: number[] = []
  {
    let k = 0
    for (const l of vlists) {
      const ops: number[] = []
      for (let j = 0; j < l.length; j++) ops.push(vlistOp[k++]!)
      const key = ops.join(",")
      let p = patIndex.get(key)
      if (p === undefined) {
        p = patCounts.length
        patIndex.set(key, p)
        patCounts.push(ops.length)
        patOps.push(...ops)
      }
      listPat.push(p)
    }
  }

  const impls: ValidatorImpls = {}
  for (const name of customNames) impls[name] = reg.classifierFns.get(name)!

  return {
    G,
    customNames,
    impls,
    edgeCounts,
    edgeLabelLen,
    labelText,
    edgeTargetActual,
    nodeGroup,
    nodeVlist,
    nodeCount,
    totalEdges,
    patCounts,
    patOps,
    listPat,
    vlistGroup,
    litEntries,
    sets,
    attachments,
    uniqueTailCount,
    adjGid,
    adjCnt,
    adjTgt,
    patGid,
    patTgt,
    postfixLookup,
    orderSensitiveModifiers: config.orderSensitiveModifiers.join(" "),
    prefix: config.prefix,
  }
}

// ---------------------------------------------------------------------------
// output 1: in-memory Tables (runtime custom configs)
// ---------------------------------------------------------------------------

const prefixSums = (counts: ArrayLike<number>): Int32Array => {
  const out = new Int32Array(counts.length + 1)
  for (let i = 0; i < counts.length; i++) out[i + 1] = out[i]! + counts[i]!
  return out
}

export interface CompiledTables {
  tables: Tables
  validatorImpls: ValidatorImpls
  prefix?: string
}

export const compileToTables = (config: CnConfig): CompiledTables => {
  const m = compileModel(config)
  // literal pool: same interning walk the packed module performs at load
  const litCount = m.litEntries.length
  const litAnchor = new Int32Array(litCount)
  const litGroup = new Int32Array(litCount)
  const litPool = new Int32Array(litCount)
  let poolText = ""
  const poolOffsets = new Int32Array(m.uniqueTailCount * 2)
  {
    const tailRef = new Map<string, number>()
    let nextRef = 0
    let e = 0
    for (const a of m.attachments) {
      for (const tail of m.sets[a.set]!) {
        let r = tailRef.get(tail)
        if (r === undefined) {
          r = nextRef++
          tailRef.set(tail, r)
          poolOffsets[r * 2] = poolText.length
          poolOffsets[r * 2 + 1] = tail.length
          poolText += tail
        }
        litAnchor[e] = a.anchor
        litGroup[e] = a.gid
        litPool[e] = r
        e++
      }
    }
  }
  const tables: Tables = {
    GROUP_COUNT: m.G,
    edgeStart: prefixSums(m.edgeCounts),
    labelStart: prefixSums(m.edgeLabelLen),
    labelText: m.labelText,
    edgeTarget: Int32Array.from(m.edgeTargetActual),
    nodeGroup: m.nodeGroup,
    nodeVlist: m.nodeVlist,
    vlistPat: prefixSums(m.patCounts),
    vlistOps: Int32Array.from(m.patOps),
    vlistRef: Int32Array.from(m.listPat),
    vlistGroup: m.vlistGroup,
    litAnchor,
    litGroup,
    litPool,
    poolOffsets,
    poolText,
    adjGid: Int32Array.from(m.adjGid),
    adjStart: prefixSums(m.adjCnt),
    adjTgt: Int32Array.from(m.adjTgt),
    patGid: Int32Array.from(m.patGid),
    patTgt: Int32Array.from(m.patTgt),
    postfixLookupGroups: Int32Array.from(m.postfixLookup),
    customValidatorNames: m.customNames,
    orderSensitiveModifiers: m.orderSensitiveModifiers,
  }
  return { tables, validatorImpls: m.impls, prefix: m.prefix }
}

// ---------------------------------------------------------------------------
// output 2: packed ES module source (CLI / checked-in default tables)
// ---------------------------------------------------------------------------

const PACK = 0x30
const packStr = (arr: ArrayLike<number>): string => {
  const a = Array.from(arr as ArrayLike<number>)
  for (const v of a)
    if (v + PACK >= 0xd800 || v < 0)
      throw new Error("cn compiler: unpackable value " + v)
  let s = ""
  for (let i = 0; i < a.length; i += 4096) {
    s += String.fromCharCode(...a.slice(i, i + 4096).map((v) => v + PACK))
  }
  return JSON.stringify(s)
}
const plus1 = (arr: ArrayLike<number>) =>
  Array.from(arr as ArrayLike<number>, (v) => v + 1)
const zig = (arr: ArrayLike<number>) =>
  Array.from(arr as ArrayLike<number>, (v) => (v << 1) ^ (v >> 31))
const deltas = (arr: ArrayLike<number>) => {
  let prev = 0
  return Array.from(arr as ArrayLike<number>, (v) => {
    const d = v - prev
    prev = v
    return d
  })
}

export interface EmitOptions {
  /** 'ts' annotates decoder helpers; 'js' emits plain JS (default 'js') */
  lang?: "ts" | "js"
  banner?: string
}

export const compileToSource = (
  config: CnConfig,
  options: EmitOptions = {}
): string => {
  const m = compileModel(config)
  if (m.customNames.length > 0) {
    throw new Error(
      "cn compiler: configs with custom validator functions cannot be emitted as a module " +
        `(functions are not serializable): ${m.customNames.join(", ")}. ` +
        "Use createCn(config) at runtime instead."
    )
  }
  const ts = options.lang === "ts"
  // Indexed reads are asserted so the .ts output passes
  // noUncheckedIndexedAccess in the project that imports it.
  const b = ts ? "!" : ""
  const sig = {
    u: ts ? "(s: string, o = 0): Int32Array" : "(s, o = 0)",
    ps: ts ? "(counts: Int32Array): Int32Array" : "(counts)",
    dz: ts ? "(s: string): Int32Array" : "(s)",
  }
  // Sorted literal sets store their common prefix once.
  const setsText = m.sets
    .map((tails) => {
      const first = tails[0]!
      const last = tails[tails.length - 1]!
      let length = 0
      while (length < first.length && first[length] === last[length]) {
        length++
      }
      return [
        first.slice(0, length),
        ...tails.map((tail) => tail.slice(length)),
      ].join(" ")
    })
    .join("|")
  const attAnchorDelta: number[] = []
  const attGid: number[] = []
  const attSet: number[] = []
  {
    let prev = 0
    for (const a of m.attachments) {
      attAnchorDelta.push(a.anchor - prev)
      prev = a.anchor
      attGid.push(a.gid)
      attSet.push(a.set)
    }
  }
  const nodeVlistAnchors: number[] = []
  const nodeVlistValues: number[] = []
  for (let i = 0; i < m.nodeVlist.length; i++) {
    if (m.nodeVlist[i]! >= 0) {
      nodeVlistAnchors.push(i)
      nodeVlistValues.push(m.nodeVlist[i]!)
    }
  }
  const banner =
    options.banner ?? "// GENERATED by the cn compiler. Do not edit."
  return `${banner}
const P = ${PACK}
const U = ${sig.u} => {
    const out = new Int32Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) - P - o
    return out
}
const PS = ${sig.ps} => {
    const out = new Int32Array(counts.length + 1)
    for (let i = 0; i < counts.length; i++) out[i + 1] = out[i]${b} + counts[i]${b}
    return out
}
// zigzag-delta stream → running values
const DZ = ${sig.dz} => {
    const out = new Int32Array(s.length)
    let a = 0
    for (let i = 0; i < s.length; i++) {
        const z = s.charCodeAt(i) - P
        a += (z >>> 1) ^ -(z & 1)
        out[i] = a
    }
    return out
}
const GROUP_COUNT = ${m.G}
const customValidatorNames${ts ? ": string[]" : ""} = ${JSON.stringify(m.customNames)}
const edgeStart = PS(U(${packStr(m.edgeCounts)}))
const labelStart = PS(U(${packStr(m.edgeLabelLen)}))
const labelText = ${JSON.stringify(m.labelText)}
// pre-order tree: targets derived from edge counts via subtree sizes
const edgeTarget = (() => {
    const N = edgeStart.length - 1
    const sizes = new Int32Array(N)
    for (let i = N - 1; i >= 0; i--) {
        let s = 1
        let c = i + 1
        for (let k = edgeStart[i]${b}; k < edgeStart[i + 1]${b}; k++) { s += sizes[c]${b}; c += sizes[c]${b} }
        sizes[i] = s
    }
    const out = new Int32Array(edgeStart[N]${b})
    let e = 0
    for (let i = 0; i < N; i++) {
        let c = i + 1
        for (let k = edgeStart[i]${b}; k < edgeStart[i + 1]${b}; k++) { out[e++] = c; c += sizes[c]${b} }
    }
    return out
})()
const nodeGroup = U(${packStr(plus1(m.nodeGroup))}, 1)
// vlists = op-pattern pool + per-list refs; the engine indexes these directly
const vlistPat = PS(U(${packStr(m.patCounts)}))
const vlistOps = U(${packStr(m.patOps)})
const vlistRef = U(${packStr(m.listPat)})
const vlistGroup = DZ(${packStr(zig(deltas(m.vlistGroup)))})
// nodeVlist rebuilt sparse: (anchor deltas, vlist ids)
const nodeVlist = (() => {
    const out = new Int32Array(${m.nodeCount}).fill(-1)
    const A = DZ(${packStr(zig(deltas(nodeVlistAnchors)))})
    const V = DZ(${packStr(zig(deltas(nodeVlistValues)))})
    for (let i = 0; i < A.length; i++) out[A[i]${b}] = V[i]${b}
    return out
})()
const SETS = ${JSON.stringify(setsText)}.split('|').map((s) => {
    const tails = s.split(' ')
    const prefix = tails.shift()${b}
    for (let i = 0; i < tails.length; i++) {
        tails[i] = prefix + tails[i]
    }
    return tails
})
const AA = DZ(${packStr(zig(attAnchorDelta))})
const AG = DZ(${packStr(zig(deltas(attGid)))})
const AS = DZ(${packStr(zig(deltas(attSet)))})
const litAnchor = new Int32Array(${m.litEntries.length})
const litGroup = new Int32Array(${m.litEntries.length})
const litPool = new Int32Array(${m.litEntries.length})
let poolText = ''
const poolOffsets = new Int32Array(${m.uniqueTailCount * 2})
{
    const tailRef = new Map()
    let nextRef = 0
    let e = 0
    for (let i = 0; i < AA.length; i++) {
        for (const tail of SETS[AS[i]${b}]${b}) {
            let r = tailRef.get(tail)
            if (r === undefined) {
                r = nextRef++
                tailRef.set(tail, r)
                poolOffsets[r * 2] = poolText.length
                poolOffsets[r * 2 + 1] = tail.length
                poolText += tail
            }
            litAnchor[e] = AA[i]${b}
            litGroup[e] = AG[i]${b}
            litPool[e] = r
            e++
        }
    }
}
// conflict adjacency (engine builds claim bitmask CSR at init)
const adjGid = DZ(${packStr(zig(deltas(m.adjGid)))})
const adjStart = PS(U(${packStr(m.adjCnt)}))
const adjTgt = DZ(${packStr(zig(deltas(m.adjTgt)))})
const patGid = U(${packStr(m.patGid)})
const patTgt = U(${packStr(m.patTgt)})
const postfixLookupGroups = U(${packStr(m.postfixLookup)})
const orderSensitiveModifiers = ${JSON.stringify(m.orderSensitiveModifiers)}
export default {
    GROUP_COUNT, customValidatorNames, edgeStart, labelStart, labelText,
    edgeTarget, nodeGroup, nodeVlist, vlistPat, vlistOps, vlistRef, vlistGroup,
    litAnchor, litGroup, litPool, poolOffsets, poolText,
    adjGid, adjStart, adjTgt, patGid, patTgt, postfixLookupGroups,
    orderSensitiveModifiers,${m.prefix ? " prefix: " + JSON.stringify(m.prefix) + "," : ""}
}
`
}

export interface CompileStats {
  groups: number
  nodes: number
  edges: number
  liftedLiterals: number
  uniqueTails: number
  vlists: number
}

export const compileStats = (config: CnConfig): CompileStats => {
  const m = compileModel(config)
  return {
    groups: m.G,
    nodes: m.nodeCount,
    edges: m.totalEdges,
    liftedLiterals: m.litEntries.length,
    uniqueTails: m.uniqueTailCount,
    vlists: m.listPat.length,
  }
}
