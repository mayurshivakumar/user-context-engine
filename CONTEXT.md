# User Context Engine

User Context Engine derives a profile from interactions and supplies relevant memories to AI applications.

## Language

**Scope**

The boundary for a user's memories. A user-level scope belongs to the user alone. An application-level scope belongs to the user within one application.

**Memory**

A durable, normalized record of one fact, preference, goal, constraint, decision, or event within a scope. A **Memory** can inform a later interaction, including work on an ongoing task.

**Claim**

What a memory asserts. A claim consists of a relationship, a value, and any qualifiers that define where it applies.

**Relationship**

The kind of assertion a claim makes, such as a language preference or a skill. It determines which values can coexist under the same qualifiers.

**Qualifier**

A condition on a claim, such as the project or task it concerns.

**Episodic memory**

A memory of a specific event or decision.

**Semantic memory**

A memory of a generalized fact or preference.

**Evidence**

The source material supporting a **Claim** or its **Validity** in a version of a **Memory**, together with its provenance. This includes a user-authored excerpt with any context needed to interpret it, a cited profile field value or excerpt, or a submitted **Correction**.

**Source type**

How the **Evidence** supports a **Claim**. A claim is explicit when stated or submitted directly, including as a request, confirmed when the user clearly assents to an earlier proposition, and inferred when it expresses an unstated conclusion supported by user evidence.

**Evidence authority**

The precedence given to **Evidence** based on how it was supplied. A **Correction** to a **Claim** ranks highest, followed by explicit and confirmed evidence at a shared level and then inferred evidence.

**Representative evidence**

The **Evidence** that determines the source type, authority, and confidence of a **Memory**'s current **Claim**.

**Confidence**

Certainty that a **Claim** faithfully captures what its **Evidence** supports.

**Importance**

How much a **Memory** is expected to matter in future interactions.

**Correction**

An operator's revision of an existing **Memory**'s **Claim** or **Validity** that preserves its identity and creates a version with evidence for the revision.

**Observation time**

When the user made the supporting statement, replied to confirm a proposition, or reported a profile value.

**Effective time**

When a change begins to apply.

**Validity**

The period during which a claim applies.

**Replacement**

A **Claim** that takes over for an older claim at the **Effective time** of a transition the user stated or clearly confirmed.

**Profile**

A derived view of the memories eligible to represent current knowledge about a user in one scope.

**Profile summary**

Concise statements about the current **Profile**, each citing the memories that support it.

**Unresolved memory conflict**

A disagreement between memories for which the evidence does not establish which assertion should take precedence.

**Suppression**

Exclusion of a memory from context packages and profiles for the lifetime of that memory.

**Memory deletion**

Removal of one memory, its supporting evidence, and its version history.

**User-wide purge**

A reset of the memory data the engine owns for a user across all scopes that prevents pending ingestion from restoring it.

**Context package**

The ranked memories selected for a query and any retrieval warnings. Each item carries its memory ID, category, content, confidence, and source type.
