export type DataMode = "live" | "demo";

export type VehicleLiveStatus =
  | "em_movimento"
  | "motor_ligado_parado"
  | "desligado"
  | "sem_sinal";

export type JourneyFunction =
  | "Início de Direção"
  | "Início de Jornada"
  | "Início de Descanso"
  | "Início de Refeição"
  | "Início de Interjornada"
  | "Início de Descanso Semanal"
  | "[Sem Função]";

export interface FleetMetadataRow {
  plate: string;
  filial: string;
  operacao: string;
  modelo: string;
}

export interface FleetLiveVehicle {
  veiId: number;
  placa: string;
  eqp: string | null;
  tMac: boolean;
  motAtual: string | null;
  valEspelhamento: string | null;
  valEspelhamentoDaysLeft: number | null;
  vManut: number;
  ativoVcTgrId: number | null;
  grupoMacroNome: string | null;
  fmsAtivo: boolean;
  status: VehicleLiveStatus;
  communicating2h: boolean;
  lastUpdateIso: string | null;
  vel: number | null;
  evt4: number | null;
  odm: number | null;
  rpm: number | null;
  bat: number | null;
  lat: number | null;
  lon: number | null;
  mun: string | null;
  uf: string | null;
  rod: string | null;
  rua: string | null;
  ori: number | null;
  lastMacroTimeIso: string | null;
  lastMacroName: string | null;
  lastMacroFunction: JourneyFunction | null;
  lastMacroText: string | null;
}

export interface FleetLiveKpis {
  totalActive: number;
  communicating2h: number;
  moving: number;
  idleEngineOn: number;
  ignitionOff: number;
  noSignal: number;
  pendingMirroring: number;
  expiringMirroring30d: number;
}

export interface FleetLiveResponse {
  mode: DataMode;
  generatedAtIso: string;
  lastSyncAtIso: string | null;
  syncWarning?: string | null;
  kpis: FleetLiveKpis;
  macroGroups: Array<{ tgrId: number; nm: string; count: number }>;
  vehicles: FleetLiveVehicle[];
}

export interface IdleSpeedVehicleRow {
  veiId: number;
  placa: string;
  drivers: string[];
  idleSeconds: number;
  idleHours: number;
  evt54Count: number;
  movingSeconds: number;
  movingHours: number;
  avgMovingSpeedKmh: number;
  maxSpeedKmh: number;
  deltaOdmKm: number;
  validPositionsCount: number;
  totalMessagesCount: number;
  cappedGapsCount: number;
}

export interface IdleSpeedKpis {
  totalVehicles: number;
  vehiclesWithIdle: number;
  totalIdleHours: number;
  avgIdleHoursPerVehicle: number;
  totalEvt54: number;
  maxSpeedKmh: number;
  totalDeltaOdmKm: number;
  totalMovingHours: number;
}

export interface IdleSpeedResponse {
  mode: DataMode;
  startIso: string;
  endIso: string;
  maxGapMinutes: number;
  generatedAtIso: string;
  truncated?: boolean;
  messageLimit?: number;
  kpis: IdleSpeedKpis;
  rows: IdleSpeedVehicleRow[];
}

export interface DecodedDMac {
  titulo: string;
  destino: string | null;
  km: string | null;
  local: string | null;
  hora: string | null;
  trajeto: string | null;
  observacao: string | null;
}

export interface MacroFeedItem {
  mId: string;
  veiId: number;
  placa: string;
  dtIso: string;
  kind: "macro" | "troca_motorista";
  tfrId: number | null;
  macroName: string;
  funcaoJornada: JourneyFunction;
  motId: number | null;
  motNome: string | null;
  mun: string | null;
  uf: string | null;
  rua: string | null;
  odm: number | null;
  dMacRaw: string | null;
  dMac: DecodedDMac | null;
}

export interface VehicleJourneySummary {
  veiId: number;
  placa: string;
  motAtual: string | null;
  currentFunction: JourneyFunction | "Sem macro no período";
  currentMacroName: string | null;
  lastMacroAtIso: string | null;
  minutesInCurrentState: number | null;
  macrosCount: number;
  driverChangesCount: number;
  mun: string | null;
  uf: string | null;
}

export interface MacrosJourneyResponse {
  mode: DataMode;
  startIso: string;
  endIso: string;
  generatedAtIso: string;
  truncated?: boolean;
  rowLimit?: number;
  stateDistribution: Array<{
    funcao: JourneyFunction | "Sem macro no período";
    count: number;
  }>;
  feed: MacroFeedItem[];
  byVehicle: VehicleJourneySummary[];
}

export interface EndpointSyncStatus {
  endpoint: string;
  ultimoMid: string;
  lastSyncAtIso: string | null;
  nextAllowedAtIso: string | null;
  cooldownUntilIso: string | null;
  lastStatus: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastDurationMs: number | null;
  lastRecordCount: number;
}

export interface MirroringVehicleItem {
  veiId: number;
  placa: string;
  status: "ativo" | "pendente";
  valEspelhamento: string | null;
  daysLeft: number | null;
  propNome: string | null;
}

export interface MacroCatalogItem {
  cod: number | null;
  tfrId: number;
  tgrId: number;
  groupName: string;
  nm: string;
  funcaoJornada: JourneyFunction;
}

export interface AccessoryDistItem {
  acvId: number;
  descricao: string;
  vehicleCount: number;
}

export interface HealthCatalogsResponse {
  mode: DataMode;
  serverTimeBrtIso: string;
  webserviceUrl: string;
  readOnlyEnforced: boolean;
  fleetGateOpen: boolean;
  activeVehiclesCount: number;
  pendingVehiclesCount: number;
  totalMirroredCount: number;
  ultimoMid: string;
  totalMessagesStored: number;
  macroMessagesStored: number;
  oldestMessageIso: string | null;
  newestMessageIso: string | null;
  messageRetentionDays: number;
  /** Minutes since last successful RequestMensagemCB sync (null if never). */
  cbCollectionLagMinutes: number | null;
  /** True when lag exceeds ~15 min — risk of permanent CB loss if gap grows past ~1–2 h. */
  cbCollectionLagWarning: boolean;
  endpoints: EndpointSyncStatus[];
  mirroringSample: MirroringVehicleItem[];
  expiringMirroring: MirroringVehicleItem[];
  phenixMacroMap: MacroCatalogItem[];
  accessoriesDist: AccessoryDistItem[];
}

export interface HistoryQueryFilters {
  startDate: Date;
  endDate: Date;
  plates: string[];
  driverName: string | null;
  motId: number | null;
}

export interface HistoryMessageRow {
  mId: string;
  veiId: number;
  placa: string;
  dtIso: string;
  dtIncIso: string | null;
  tpMsg: number;
  ori: number | null;
  lat: number | null;
  lon: number | null;
  mun: string | null;
  uf: string | null;
  rod: string | null;
  rua: string | null;
  vel: number | null;
  evt4: number | null;
  odm: number | null;
  rpm: number | null;
  bat: number | null;
  motId: number | null;
  motNome: string | null;
  tfrId: number | null;
  dMacRaw: string | null;
  dMac: DecodedDMac | null;
  macroName: string | null;
  macroGroupName: string | null;
  funcaoJornada: JourneyFunction | null;
  kmDigitado: string | null;
  evt54: boolean;
  evt59: boolean;
  mLog: boolean;
  evtJson: Record<string, boolean | number | string>;
  mapUrl: string | null;
}

export interface HistorySummary {
  startIso: string;
  endIso: string;
  firstMessageIso: string | null;
  lastMessageIso: string | null;
  messageCount: number;
  vehicleCount: number;
  plates: string[];
  drivers: string[];
  driverChangesCount: number;
  driverChanges: Array<{
    dtIso: string;
    placa: string;
    motNome: string | null;
    motId: number | null;
  }>;
  macrosCount: number;
  offlineCount: number;
  evt54Count: number;
  stopEvents: number;
  idleSeconds: number;
  idleHours: number;
  movingSeconds: number;
  movingHours: number;
  deltaOdmKm: number;
  avgMovingSpeedKmh: number;
  maxSpeedKmh: number;
  summaryTruncated: boolean;
  maxGapMinutes: number;
}

export interface HistoryResponse {
  mode: DataMode;
  generatedAtIso: string;
  maskLgpd: boolean;
  totalMatching: number;
  truncatedTotal: boolean;
  pageSize: number;
  nextCursor: string | null;
  hasMore: boolean;
  summary: HistorySummary;
  rows: HistoryMessageRow[];
}
