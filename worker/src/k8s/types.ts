export interface K8sObjectMeta {
  name?: string;
  namespace?: string;
  uid?: string;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: Array<{ kind?: string; name?: string; uid?: string }>;
}

export interface K8sContainer {
  name?: string;
  image?: string;
  command?: string[];
  args?: string[];
  env?: Array<{ name: string; value?: string }>;
}

export interface K8sPodTemplate {
  metadata?: K8sObjectMeta;
  spec?: {
    containers?: K8sContainer[];
  };
}

export interface K8sDeployment {
  metadata?: K8sObjectMeta;
  spec?: {
    replicas?: number;
    selector?: { matchLabels?: Record<string, string> };
    template?: K8sPodTemplate;
  };
  status?: {
    replicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    updatedReplicas?: number;
  };
}

export interface K8sReplicaSet {
  metadata?: K8sObjectMeta;
  spec?: {
    replicas?: number;
    template?: K8sPodTemplate;
  };
  status?: {
    replicas?: number;
    readyReplicas?: number;
  };
}

export interface K8sPod {
  metadata?: K8sObjectMeta;
  spec?: {
    containers?: K8sContainer[];
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      name?: string;
      ready?: boolean;
      restartCount?: number;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; exitCode?: number; message?: string };
        running?: { startedAt?: string };
      };
    }>;
  };
}

export interface K8sEvent {
  metadata?: K8sObjectMeta;
  involvedObject?: { kind?: string; name?: string };
  reason?: string;
  message?: string;
  type?: string;
  lastTimestamp?: string;
  eventTime?: string;
  count?: number;
}

export interface K8sList<T> {
  items?: T[];
}

export interface ClusterClient {
  getHealth(deployment?: string): Promise<import("../types").ClusterHealth>;
  inspectDeploys(deployment?: string): Promise<import("../types").DeployHistory>;
  readErrorLogs(deployment?: string): Promise<{ summary: string; lines: string[] }>;
  rollback(deployment: string): Promise<{ summary: string; revision: string }>;
  scale(deployment: string, replicas: number): Promise<{ summary: string; replicas: number }>;
  injectFault(): Promise<void>;
  resetHealthy(): Promise<void>;
}
