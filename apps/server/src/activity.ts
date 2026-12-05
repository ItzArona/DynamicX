export type ConstructionStatus = 'IDLE' | 'WORKING' | 'INACTIVE';
interface Session { heartbeat: number; projects: Map<string, number> }

// Transport liveness and project activity are deliberately separate clocks.
export class ProjectActivity {
  static readonly idleMs = 15_000;
  static readonly leaseMs = 45_000;
  private sessions = new Map<string, Session>();
  private published = new Map<string, ConstructionStatus>();
  constructor(private notify: (projectId: string, status: ConstructionStatus) => void, private now = Date.now) {}
  heartbeat(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid MCP session ID');
    this.sessions.set(id, { heartbeat: this.now(), projects: this.sessions.get(id)?.projects || new Map() });
  }
  touch(id: string, projectId: string) {
    this.heartbeat(id);
    this.sessions.get(id)!.projects.set(projectId, this.now());
    this.publish(projectId);
  }
  disconnect(id: string) {
    const session = this.sessions.get(id); this.sessions.delete(id);
    for (const projectId of session?.projects.keys() || []) this.publish(projectId);
  }
  status(projectId: string): ConstructionStatus {
    let active = false;
    for (const session of this.sessions.values()) {
      const last = session.projects.get(projectId);
      if (last === undefined || this.now() - session.heartbeat >= ProjectActivity.leaseMs) continue;
      active = true;
      if (this.now() - last < ProjectActivity.idleMs) return 'WORKING';
    }
    return active ? 'IDLE' : 'INACTIVE';
  }
  sweep() {
    for (const [id, session] of this.sessions) if (this.now() - session.heartbeat >= ProjectActivity.leaseMs) this.disconnect(id);
    for (const id of this.published.keys()) this.publish(id);
  }
  forget(projectId: string) { this.published.delete(projectId); for (const session of this.sessions.values()) session.projects.delete(projectId); }
  private publish(projectId: string) {
    const status = this.status(projectId);
    if (this.published.get(projectId) === status) return;
    this.published.set(projectId, status); this.notify(projectId, status);
  }
}
