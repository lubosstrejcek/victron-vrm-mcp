export interface VrmUserResponse {
  success: boolean;
  user: {
    id: number;
    name: string | null;
    email: string | null;
    country: string | null;
    accessLevel: number;
  };
}

export interface VrmInstallationRecord {
  idSite: number;
  accessLevel: number;
  owner: boolean;
  is_admin: boolean;
  name: string;
  identifier: string;
  idUser: number;
  pvMax?: number;
  timezone?: string;
}

export interface VrmInstallationsResponse {
  success: boolean;
  records: VrmInstallationRecord[];
}
