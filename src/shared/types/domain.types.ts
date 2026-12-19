// src/shared/types/domain.types.ts
// Types métier unifiés V2 (couche partagée pure — zéro import Vue / Node / SQL / réseau).

export type ThemeId =
  | 'editorial-light'
  | 'dark'
  | 'warm'
  | 'librairie'
  | 'studio'
  | 'atelier-bd'
  | 'nocturne';
export type LocaleId = 'fr';
export type FamilyDetachPolicy = 'member_choice' | 'owner_only';

export type BookMainCategory =
  | 'BD'
  | 'Manga'
  | 'Comics'
  | 'Roman'
  | 'Jeunesse'
  | 'Essai'
  | 'Poésie / Théâtre'
  | 'Pratique'
  | 'Art / Beau livre'
  | 'Autre';

/** Source de vérité unique des catégories principales (partagée création, édition, Photo IA et Admin). */
export const BOOK_MAIN_CATEGORIES: readonly BookMainCategory[] = [
  'BD',
  'Manga',
  'Comics',
  'Roman',
  'Jeunesse',
  'Essai',
  'Poésie / Théâtre',
  'Pratique',
  'Art / Beau livre',
  'Autre'
] as const;

export type OwnershipStatus = 'none' | 'wish' | 'owned';
export type ReadingStatus = 'none' | 'to_read' | 'reading' | 'read' | 'abandoned';
export type LibraryMemberRole = 'owner' | 'member';
export type BookSourceOrigin = 'auto' | 'manual';

export type BackgroundJobType =
  | 'photo_ocr'
  | 'photo_retry_item'
  | 'photo_commit'
  | 'voice_ai'
  | 'voice_commit'
  | 'series_batch_commit'
  | 'series_expand'
  | 'series_enrich_volumes'
  | 'series_apply_edition_covers'
  | 'book_enrich'
  | 'collection_import'
  | 'collection_import_ai_rescue'
  | 'releases_check';
export type BackgroundJobStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';
export type JobCancelMode = 'discard' | 'keep_processed';

export type NotificationFrequency = 'off' | 'daily' | 'weekly' | 'monthly';
export type NotificationChannel = 'push' | 'email' | 'both';

export type AcquisitionChannel =
  | 'barcode_simple'
  | 'barcode_burst'
  | 'manual_isbn'
  | 'quick_check'
  | 'text_search'
  | 'photo_ai'
  | 'voice_ai'
  | 'import';

/**
 * Surcharges privées verrouillées par le Foyer (Couche 3 > Couche 2 > Couche 1).
 */
export interface LibraryBookOverrides {
  title?: string;
  authors?: string[];
  scriptwriters?: string[];
  illustrators?: string[];
  colorists?: string[];
  seriesId?: string | null;
  seriesName?: string | null;
  volumeNumber?: number | null;
  volumeLabel?: string | null;
  sortOrder?: number | null;
  isHorsSerie?: boolean;
  isIntegral?: boolean;
  includedVolumes?: string[];
  publisher?: string | null;
  publishYear?: string | null;
  pageCount?: number | null;
  mainCategory?: BookMainCategory;
  genres?: string[];
  coverKey?: string | null;
  hiddenSeriesIds?: string[];
  oneShotForced?: boolean;
}

export interface ParentIntegralRef {
  integralBookId: string;
  title: string;
  isbn13?: string;
}

export type RelatedOwnershipKind =
  | 'integral_volumes_owned'
  | 'same_volume_other_edition'
  | 'other_edition_in_franchise';

export interface RelatedOwnershipHint {
  kind: RelatedOwnershipKind;
  /** Pour 'integral_volumes_owned' : détail exact des tomes contenus, déjà possédés et manquants */
  includedVolumes?: string[];
  ownedVolumes?: string[];
  missingVolumes?: string[];
  totalIncludedVolumes?: number;
  isFullyCovered?: boolean;
  /** Pour 'same_volume_other_edition' : fiche déjà possédée pour le même tome */
  matchedBookId?: string;
  matchedBookTitle?: string;
  matchedVolumeLabel?: string | null;
  /** Pour 'other_edition_in_franchise' : autre série / autre découpage de la même franchise */
  relatedSeriesId?: string;
  relatedSeriesName?: string;
  ownedCountInRelatedSeries?: number;
}

export interface BookEditionSummary {
  isbn13: string;
  publisher?: string | null;
  collectionName?: string | null;
  publishYear?: string | null;
  pageCount?: number | null;
  coverKey?: string | null;
  coverUrl?: string | null;
  source?: string | null;
}

export interface CoverCandidateEditionMeta {
  isbn13?: string | null;
  publisher?: string | null;
  collectionName?: string | null;
  publishYear?: string | null;
  lineageKey: string;
  lineageLabel: string;
  isbnPrefix?: string | null;
}

export interface CoverCandidateItem {
  id: string;
  kind: 'local' | 'external';
  coverKey?: string;
  url: string;
  label: string;
  /** Présent uniquement pour une couverture issue d'une édition identifiable (jamais photo perso / URL libre) */
  edition?: CoverCandidateEditionMeta | null;
}

export type SeriesCoverPropagationScope = 'single' | 'all' | 'selected';

export interface SeriesEditionTargetInput {
  isbn13?: string | null;
  publisher?: string | null;
  collectionName?: string | null;
  isbnPrefix?: string | null;
  lineageKey?: string | null;
  label?: string | null;
}

export interface SeriesEditionCoverPreviewItem {
  bookId: string;
  title: string;
  volumeNumber: number | null;
  volumeLabel: string | null;
  isIntegral: boolean;
  ownershipStatus: OwnershipStatus;
  hasUserCoverOverride: boolean;
  currentCoverUrl: string | null;
  matchedCoverKey: string | null;
  matchedCoverUrl: string | null;
  matchedIsbn13: string | null;
  matchedPublisher: string | null;
  matchedCollectionName: string | null;
  matchStatus: 'ready' | 'same' | 'missing';
}

export interface SeriesEditionCoverPreviewResponse {
  seriesId: string;
  seriesName: string;
  sourceBookId: string;
  editionLabel: string;
  lineageKey: string;
  publisher: string | null;
  collectionName: string | null;
  isbnPrefix: string | null;
  totalCount: number;
  readyCount: number;
  sameCount: number;
  missingCount: number;
  items: SeriesEditionCoverPreviewItem[];
}

export interface ApplySeriesEditionCoversResponse {
  appliedBookIds: string[];
  appliedCount: number;
  missingBookIds: string[];
  backgroundJobId: string | null;
}

export interface ActiveLoanView {
  id: string;
  bookId: string;
  borrowerName: string;
  loanedAt: string;
  notes?: string | null;
}

export interface UserReadingStateView {
  status: ReadingStatus;
  rating: number;
  notes: string;
  updatedAt: string | null;
}

/**
 * Représentation fusionnée d'un livre servie à l'UI (Couche 3 > Couche 2 > Couche 1).
 */
export interface BookView {
  id: string;
  workCanonicalId: string;
  title: string;
  seriesId: string | null;
  seriesName: string | null;
  franchiseId: string | null;
  volumeNumber: number | null;
  volumeLabel: string | null;
  sortOrder: number | null;
  isHorsSerie: boolean;
  isIntegral: boolean;
  includedVolumes: string[];
  authors: string[];
  scriptwriters: string[];
  illustrators: string[];
  colorists: string[];
  publisher: string | null;
  collectionName: string | null;
  publishYear: string | null;
  pageCount: number | null;
  description: string | null;
  language: string;
  mainCategory: BookMainCategory;
  genres: string[];
  coverKey: string | null;
  coverUrl: string | null;
  primaryIsbn13: string | null;
  knownIsbns: string[];
  editions: BookEditionSummary[];
  ownershipStatus: OwnershipStatus;
  wishedByName: string | null;
  ownedViaIntegral: ParentIntegralRef | null;
  relatedOwnership?: RelatedOwnershipHint | null;
  activeLoan: ActiveLoanView | null;
  readingState: UserReadingStateView | null;
  hasUserOverrides: boolean;
  hiddenSeriesIds: string[];
  shelfId?: string | null;
  updatedAt: string;
}

export type ShelfLevelLabels = string[];

export interface ShelfItem {
  id: string;
  parentId: string | null;
  level: 1 | 2 | 3;
  name: string;
  sortOrder: number;
  directBooksCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryShelvesPayload {
  levelLabels: ShelfLevelLabels;
  shelves: ShelfItem[];
  unassignedBooksCount: number;
}

export interface SeriesView {
  id: string;
  franchiseId: string | null;
  canonicalName: string;
  editionSignature: string | null;
  aliases: string[];
  primaryAuthors: string[];
  wikidataQid: string | null;
  isCompleteExpanded: boolean;
  knownVolumesCount: number;
  ownedCount: number;
  coverUrl: string | null;
  updatedAt: string;
}

export interface BackgroundJobView {
  id: string;
  type: BackgroundJobType;
  status: BackgroundJobStatus;
  progressDone: number;
  progressTotal: number;
  targetSeriesId?: string | null;
  errorMessage: string | null;
  result: unknown;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ImportInputProfileCode =
  | 'isbn_only'
  | 'isbn_title'
  | 'isbn_series_vol'
  | 'isbn_meta'
  | 'series_vol_title'
  | 'series_vol'
  | 'series_author'
  | 'series_only'
  | 'title_vol_author'
  | 'title_vol'
  | 'title_author'
  | 'title_only'
  | 'other';

export type CollectionImportResolutionChannel =
  | 'isbn_direct'
  | 'search_to_isbn'
  | 'cache'
  | 'ai_catalog_rewrite'
  | 'ai_web_search'
  | 'unmatched';

export type BenchmarkWarningCode =
  | 'missing_cover'
  | 'title_mismatch'
  | 'volume_mismatch'
  | 'series_mismatch'
  | 'author_mismatch'
  | 'integral_mismatch';

export type BenchmarkVerdict = 'ok' | 'warning' | 'failed';

export interface CollectionImportComparisonSnapshot {
  title: string;
  seriesId: string | null;
  seriesName: string | null;
  volumeNumber: number | null;
  isIntegral: boolean;
  includedVolumes: string[];
  authors: string[];
  publisher: string | null;
  publishYear?: string | null;
  mainCategory: BookMainCategory;
  coverUrl: string | null;
}

export interface CollectionImportComparisonItem {
  rowNumber: number;
  input: {
    isbn: string | null;
    title: string | null;
    series: string | null;
    volumeNumber: string | null;
    author: string | null;
    publisher: string | null;
    publishYear?: string | null;
    isIntegral: boolean | null;
    includedVolumes: string[];
    testCategory: string | null;
    notes: string | null;
    inputProfile: ImportInputProfileCode;
  };
  status: 'matched' | 'unmatched';
  resolutionChannel: CollectionImportResolutionChannel;
  unmatchedReason: 'isbn_not_found' | 'catalog_not_found' | null;
  durationMs: number;
  resolvedBookId: string | null;
  resolvedIsbn13: string | null;
  snapshot: CollectionImportComparisonSnapshot | null;
}

export type ImportReportBucket = 'certain' | 'doubt' | 'failed';

export type ImportDoubtReason =
  | 'ai_rescued'
  | 'volume_mismatch'
  | 'series_mismatch'
  | 'title_mismatch'
  | 'author_mismatch'
  | 'integral_mismatch';

export interface ImportReportItemView {
  rowNumber: number;
  bucket: ImportReportBucket;
  doubtReasons: ImportDoubtReason[];
  missingCover: boolean;
  verified: boolean;
  resolutionChannel: CollectionImportResolutionChannel;
  unmatchedReason: 'isbn_not_found' | 'catalog_not_found' | null;
  input: CollectionImportComparisonItem['input'];
  resolvedBookId: string | null;
  resolvedIsbn13: string | null;
  matched: CollectionImportComparisonSnapshot | null;
}

export interface ImportReportSummary {
  totalRows: number;
  certainCount: number;
  doubtCount: number;
  failedCount: number;
  skippedCount: number;
  verifiedCount: number;
  missingCoverCount: number;
}

export interface ImportReportAiRescueMeta {
  configured: boolean;
  eligibleCount: number;
  triedCount: number;
  batchSize: number;
  activeJobId: string | null;
  searchGroundingAvailable?: boolean;
  monthlySearchUsed?: number;
  monthlySearchCap?: number;
}

export type ImportAiSearchGroundingSkipReason =
  | 'global_cap_reached'
  | 'provider_quota_or_free_tier'
  | 'disabled';

export interface ImportAiRescueJobResultPayload {
  parentJobId: string;
  filename: string;
  attemptedCount: number;
  rescuedCount: number;
  pass1RescuedCount?: number;
  pass2RescuedCount?: number;
  certainRescuedCount: number;
  doubtRescuedCount: number;
  rejectedCount: number;
  notFoundCount: number;
  batchesExecuted: number;
  searchQueriesUsed?: number;
  searchGroundingSkippedReason?: ImportAiSearchGroundingSkipReason | null;
  stoppedByQuota?: boolean;
  stoppedByGlobalBudget?: boolean;
  stoppedEarly?: boolean;
  errorMessage?: string | null;
}

export interface ImportReportPayload {
  jobId: string;
  filename: string;
  status: BackgroundJobStatus;
  defaultStatus: 'owned' | 'wish';
  createdAt: string;
  updatedAt: string;
  summary: ImportReportSummary;
  aiRescue?: ImportReportAiRescueMeta;
  bucket: ImportReportBucket | 'all';
  totalFiltered: number;
  page: number;
  pageSize: number;
  items: ImportReportItemView[];
}

export interface ImportHistoryEntry {
  jobId: string;
  filename: string;
  status: BackgroundJobStatus;
  createdAt: string;
  updatedAt: string;
  summary: ImportReportSummary;
}

export interface AdminBenchmarkLiveBookState extends CollectionImportComparisonSnapshot {
  seriesTotalVolumes: number;
  seriesExpanded: boolean;
  editionsCount: number;
}

export interface AdminBenchmarkLiveItem extends CollectionImportComparisonItem {
  live: AdminBenchmarkLiveBookState | null;
  warnings: BenchmarkWarningCode[];
  verdict: BenchmarkVerdict;
}

export interface AdminBenchmarkJobSummary {
  totalRows: number;
  processedRows: number;
  matchedCount: number;
  okCount: number;
  warningCount: number;
  unmatchedCount: number;
  missingCoverCount: number;
  resolvedByIsbnCount: number;
  resolvedBySearchCount: number;
  avgDurationMs: number;
}

export interface AdminBenchmarkJobView {
  id: string;
  filename: string;
  status: BackgroundJobStatus;
  progressDone: number;
  progressTotal: number;
  createdAt: string;
  updatedAt: string;
  summary: AdminBenchmarkJobSummary;
  items: AdminBenchmarkLiveItem[];
  hasGroundTruth?: boolean;
  groundTruthFilename?: string | null;
  latestReportFilename?: string | null;
}

export type BenchmarkCheckField =
  | 'resolved'
  | 'isbn'
  | 'title'
  | 'series'
  | 'collection_trap'
  | 'volume'
  | 'media'
  | 'author'
  | 'publisher'
  | 'integral'
  | 'cover'
  | 'user_data';

export interface GroundTruthRow {
  ligne: number;
  fichierOrigine: string | null;
  ligneFichier: number | null;
  categorie: string | null;
  profilEntree: string | null;
  media: string | null;
  isbnVerifie: string | null;
  titreAttendu: string | null;
  serieAttendue: string | null;
  tomeAttendu: string | null;
  auteurAttendu: string | null;
  editeurAttendu: string | null;
  collectionEditoriale: string | null;
  integraleAttendue: boolean | null;
  tomesInclusAttendus: string[];
  statutAttendu: OwnershipStatus | null;
  lectureAttendue: ReadingStatus | null;
  noteAttendue: number | null;
  notesAttendues: string | null;
  regleVerification: string | null;
}

export interface BenchmarkFieldCheck {
  field: BenchmarkCheckField;
  status: 'pass' | 'fail' | 'na';
  expected: string;
  actual: string;
  detail?: string;
}

export interface BenchmarkGradedActualState {
  resolved: boolean;
  bookId: string | null;
  primaryIsbn13: string | null;
  knownIsbns: string[];
  title: string | null;
  seriesId: string | null;
  seriesName: string | null;
  seriesTotalVolumes: number;
  seriesExpanded: boolean;
  volumeNumber: number | null;
  authors: string[];
  publisher: string | null;
  allPublishers: string[];
  collectionName: string | null;
  mainCategory: BookMainCategory | null;
  catalogIsIntegral: boolean;
  effectiveIsIntegral: boolean;
  effectiveIncludedVolumes: string[];
  coverUrl: string | null;
  ownershipStatus: OwnershipStatus | null;
  readingStatus: ReadingStatus | null;
  rating: number | null;
  notes: string | null;
  resolutionChannel: CollectionImportResolutionChannel;
  unmatchedReason: 'isbn_not_found' | 'catalog_not_found' | null;
  durationMs: number;
}

export interface BenchmarkGradedItem {
  rowNumber: number;
  dataLineNumber: number;
  input: CollectionImportComparisonItem['input'];
  expected: GroundTruthRow;
  actual: BenchmarkGradedActualState;
  checks: BenchmarkFieldCheck[];
  failedFields: BenchmarkCheckField[];
  verdict: 'perfect' | 'partial' | 'failed';
  passedChecksCount: number;
  evaluatedChecksCount: number;
}

export interface BenchmarkRateBucket {
  key: string;
  label: string;
  total: number;
  resolved: number;
  perfect: number;
  partial: number;
  failed: number;
  resolvedRatePct: number;
  perfectRatePct: number;
}

export interface BenchmarkFieldStat {
  field: BenchmarkCheckField;
  passed: number;
  evaluated: number;
  failed: number;
  passRatePct: number;
}

export type BenchmarkSeriesAuditFlag =
  | 'not_expanded'
  | 'single_volume'
  | 'duplicate_volume_numbers'
  | 'volume_gaps'
  | 'mixed_media'
  | 'missing_covers'
  | 'missing_isbns'
  | 'generic_titles';

export interface BenchmarkSeriesVolumeSummary {
  bookId: string;
  title: string;
  volumeNumber: number | null;
  volumeLabel: string | null;
  isHorsSerie: boolean;
  isIntegral: boolean;
  includedVolumes: string[];
  primaryIsbn13: string | null;
  publisher: string | null;
  mainCategory: BookMainCategory;
  hasCover: boolean;
  authors: string[];
  isGenericTitle: boolean;
}

export interface BenchmarkSeriesAuditEntry {
  seriesId: string;
  canonicalName: string;
  editionSignature: string | null;
  franchiseName: string | null;
  wikidataQid: string | null;
  isCompleteExpanded: boolean;
  totalCount: number;
  regularVolumesCount: number;
  horsSerieCount: number;
  integralsCount: number;
  coversCount: number;
  missingIsbnCount: number;
  genericTitlesCount: number;
  duplicateVolumeNumbers: number[];
  missingVolumeGaps: number[];
  distinctMedia: BookMainCategory[];
  flags: BenchmarkSeriesAuditFlag[];
  sourceRowNumbers: number[];
  volumes: BenchmarkSeriesVolumeSummary[];
}

export interface AdminBenchmarkGradedReport {
  jobId: string;
  inputFilename: string;
  groundTruthFilename: string;
  alignmentMode: 'fichier_origine' | 'ligne';
  generatedAt: string;
  activeCatalogJobsCount: number;
  totals: {
    evaluatedRows: number;
    unalignedRows: number;
    resolvedRows: number;
    perfectRows: number;
    partialRows: number;
    failedRows: number;
    resolvedRatePct: number;
    perfectRatePct: number;
    fieldAccuracyPct: number;
    avgDurationMs: number;
  };
  fieldStats: BenchmarkFieldStat[];
  byCategory: BenchmarkRateBucket[];
  byProfile: BenchmarkRateBucket[];
  seriesAudit: BenchmarkSeriesAuditEntry[];
  items: BenchmarkGradedItem[];
}

// ==================== DICTÉE VOCALE IA ====================

export type VoiceIntentMediaHint = 'BD' | 'Manga' | 'Comics' | 'Roman' | 'Jeunesse' | 'Essai' | 'Autre';
export type VoiceSeriesSelectionMode = 'all' | 'all_except' | 'include_list';

export interface VoiceExcludedTitleHint {
  volume?: string;
  title: string;
}

export interface VoiceSeriesRangeIntent {
  kind: 'series_range';
  series: string;
  author?: string;
  publisher?: string;
  collection?: string;
  mediaHint?: VoiceIntentMediaHint;
  selectionMode: VoiceSeriesSelectionMode;
  includedVolumes?: string[];
  excludedVolumes?: string[];
  excludedTitleHints?: VoiceExcludedTitleHint[];
  isIntegral?: boolean;
  notes?: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface VoiceSingleBookIntent {
  kind: 'single_book';
  title: string;
  series?: string;
  volumeNumber?: string;
  author?: string;
  publisher?: string;
  collection?: string;
  mediaHint?: VoiceIntentMediaHint;
  isIntegral?: boolean;
  includedVolumes?: string[];
  notes?: string;
  confidence: 'high' | 'medium' | 'low';
}

export type VoiceExtractedEntry = VoiceSeriesRangeIntent | VoiceSingleBookIntent;

export interface VoiceSeriesVolumeOption {
  volumeNumber: number | null;
  volumeLabel: string;
  title: string;
  bookId?: string | null;
  isbn13?: string | null;
  /** Autres ISBN-13 connus de ce même tome (triés du plus récent au plus ancien) pour le repli d'aperçu couverture. */
  fallbackIsbns?: string[];
  coverUrl?: string | null;
  alreadyStatus: OwnershipStatus;
  isHorsSerie?: boolean;
  isIntegral?: boolean;
  includedVolumes?: string[];
  source: 'local' | 'wikidata' | 'bnf' | 'inventaire' | 'hint';
}

export interface VoiceSeriesOption {
  id: string;
  seriesId?: string | null;
  canonicalName: string;
  editionSignature?: string | null;
  mediaFamily: 'graphic' | 'prose' | 'neutral';
  mediaLabel?: string | null;
  authors: string[];
  publisher?: string | null;
  collectionName?: string | null;
  collectionNames?: string[];
  medianPageCount?: number | null;
  isIntegralGroup?: boolean;
  sampleTitles?: string[];
  matchesRequestedEdition?: boolean;
  wikidataQid?: string | null;
  coverUrl?: string | null;
  volumes: VoiceSeriesVolumeOption[];
  source: 'local' | 'wikidata' | 'bnf';
}

export interface VoiceBookCandidateOption {
  bookId?: string | null;
  isbn13: string;
  title: string;
  seriesName: string | null;
  volumeNumber: string | null;
  authors: string[];
  publisher: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  isIntegral?: boolean;
  includedVolumes?: string[];
  mainCategory?: BookMainCategory;
  source: string;
}

export interface VoiceResolvedSeriesItem {
  id: string;
  kind: 'series';
  rawIntent: VoiceSeriesRangeIntent;
  status: 'identified' | 'doubt' | 'unresolved';
  seriesOptions: VoiceSeriesOption[];
  selectedSeriesOptionId: string | null;
  /** Liste des `volumeLabel` sélectionnés pour ajout (manquants simplement absents / décochés). */
  selectedVolumes: string[];
  ignored: boolean;
  warningMessage?: string | null;
  committedCount?: number;
}

export interface VoiceResolvedBookItem {
  id: string;
  kind: 'book';
  rawIntent: VoiceSingleBookIntent;
  status: 'identified' | 'doubt' | 'unresolved';
  options: VoiceBookCandidateOption[];
  selectedOptionIsbn13: string | null;
  selected: boolean;
  ignored: boolean;
  alreadyStatus: OwnershipStatus;
  committedBookId?: string | null;
}

export type VoiceResolvedItem = VoiceResolvedSeriesItem | VoiceResolvedBookItem;

export interface VoiceJobResultPayload {
  transcript: string;
  items: VoiceResolvedItem[];
  committedAt?: string | null;
  committedCount?: number;
  unresolvedLabels?: string[];
}

// ==================== SÉLECTEUR DE SÉRIE UNIFIÉ (RECHERCHE TEXTE / DICTÉE VOCALE IA) ====================

export interface CatalogSearchSeriesDiscovery {
  querySeriesName: string;
  options: VoiceSeriesOption[];
  selectedOptionId: string | null;
  /** Numéros/labels pré-sélectionnés (ex. uniquement le tome demandé dans une recherche ciblée). */
  preselectedVolumes: string[];
  warningMessage: string | null;
}

// ==================== RATTRAPAGE NOCTURNE DES FICHES MANUELLES ====================

export interface ManualBookMatchCandidateSnapshot {
  isbn13: string;
  title: string;
  subtitle?: string | null;
  seriesName: string | null;
  volumeNumber: number | null;
  authors: string[];
  publisher: string | null;
  publishYear: string | null;
  mainCategory: BookMainCategory;
  coverUrl: string | null;
  isIntegral: boolean;
  includedVolumes: string[];
  source: string;
}

export interface ManualBookMatchSuggestionView {
  manualBookId: string;
  foundAt: string;
  manualBook: {
    id: string;
    title: string;
    seriesName: string | null;
    volumeNumber: number | null;
    authors: string[];
    publisher: string | null;
    publishYear: string | null;
    primaryIsbn13: string | null;
    mainCategory: BookMainCategory;
    coverKey: string | null;
    coverUrl: string | null;
    isIntegral: boolean;
    includedVolumes: string[];
    ownershipStatus: OwnershipStatus;
    createdAt: string;
  };
  candidate: ManualBookMatchCandidateSnapshot;
}

// ==================== TABLEAU DE BORD ADMIN AGRÉGÉ (ZÉRO DÉTAIL PRIVÉ) ====================

export const ADMIN_CATALOG_SORT_KEYS = [
  'updated_desc',
  'created_desc',
  'created_asc',
  'publish_year_desc',
  'publish_year_asc',
  'category_asc',
  'title_asc',
  'title_desc',
  'series_asc',
  'households_desc'
] as const;

export type AdminCatalogSortKey = (typeof ADMIN_CATALOG_SORT_KEYS)[number];

export type AdminRecentActivityType =
  | 'collection_import'
  | 'photo_commit'
  | 'voice_commit'
  | 'series_batch_commit';

export interface AdminRollingActivity {
  newCatalogBooks24h: number;
  newCatalogBooks7d: number;
  newCatalogBooks30d: number;
  newHouseholdAdditions24h: number;
  newHouseholdAdditions7d: number;
  newHouseholdAdditions30d: number;
  newUsers7d: number;
  newUsers30d: number;
  activeLibraries7d: number;
  activeLibraries30d: number;
}

export interface AdminCatalogHealth {
  ownedTotalAcrossLibraries: number;
  wishedTotalAcrossLibraries: number;
  activeCatalogBooksCount: number;
  booksWithCoverCount: number;
  coverCoveragePct: number;
  booksInSeriesCount: number;
  seriesLinkPct: number;
  sharedBooksCount: number;
  mutualizationPct: number;
}

export interface AdminCategoryBreakdownItem {
  category: BookMainCategory;
  count: number;
  pct: number;
}

export interface AdminCatalogEvolutionPoint {
  date: string;
  newCatalogBooks: number;
  cumulativeCatalogBooks: number;
  newHouseholdAdditions: number;
}

export interface AdminCatalogEvolution {
  days: number;
  baselineCatalogBooks: number;
  points: AdminCatalogEvolutionPoint[];
}

export interface AdminRecentActivityItem {
  id: string;
  type: AdminRecentActivityType;
  username: string;
  libraryName: string | null;
  status: BackgroundJobStatus;
  progressDone: number;
  progressTotal: number;
  importedCount: number | null;
  doubtCount: number | null;
  unmatchedCount: number | null;
  createdAt: string;
  updatedAt: string;
  durationSec: number | null;
}

export interface AdminAiGlobalBudgetView {
  monthKey: string;
  aiCallsUsed: number;
  aiCallsCap: number;
  aiCallsRemaining: number | null;
  searchQueriesUsed: number;
  searchQueriesCap: number;
  searchQueriesRemaining: number;
  dailyUserQuota: number;
}

export interface AdminOverviewView {
  usersCount: number;
  librariesCount: number;
  booksCount: number;
  editionsCount: number;
  seriesCount: number;
  franchisesCount: number;
  coversCount: number;
  coversTotalBytes: number;
  jobsCount: number;
  logsCount: number;
  activeImportsCount: number;
  openMessagesCount?: number;
  unreadMessagesCount?: number;
  pendingCollectiveProposalsCount?: number;
  cronRuns: Array<{
    job_name: string;
    last_run_key: string;
    last_run_at: string;
    status: string;
  }>;
  rollingActivity: AdminRollingActivity;
  catalogHealth: AdminCatalogHealth;
  categoryBreakdown: AdminCategoryBreakdownItem[];
  catalogEvolution: AdminCatalogEvolution;
  recentActivities: AdminRecentActivityItem[];
  aiGlobalBudget?: AdminAiGlobalBudgetView;
}

// ==================== MESSAGERIE SUPPORT BIDIRECTIONNELLE ADMIN <-> UTILISATEUR ====================

export type ContactThreadStatus = 'open' | 'replied' | 'closed';

export interface ContactMessageItemView {
  id: string;
  authorRole: 'user' | 'admin';
  authorName: string;
  body: string;
  emailSent: boolean;
  createdAt: string;
}

export interface ContactThreadSummaryView {
  id: string;
  publicToken: string;
  userId: string | null;
  username: string | null;
  senderName: string;
  senderEmail: string;
  category: 'question' | 'bug' | 'suggestion' | 'other';
  subject: string;
  pageUrl: string;
  status: ContactThreadStatus;
  unreadByAdmin: boolean;
  unreadByUser: boolean;
  messageCount: number;
  lastMessagePreview: string;
  lastAuthorRole: 'user' | 'admin';
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContactThreadDetailView {
  id: string;
  publicToken: string;
  userId: string | null;
  username: string | null;
  senderName: string;
  senderEmail: string;
  category: 'question' | 'bug' | 'suggestion' | 'other';
  subject: string;
  pageUrl: string;
  status: ContactThreadStatus;
  unreadByAdmin: boolean;
  unreadByUser: boolean;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
  messages: ContactMessageItemView[];
}

export interface PublicSupportThreadView {
  id: string;
  publicToken: string;
  senderName: string;
  category: 'question' | 'bug' | 'suggestion' | 'other';
  subject: string;
  status: ContactThreadStatus;
  createdAt: string;
  lastMessageAt: string;
  messages: ContactMessageItemView[];
}

export interface AdminUserView {
  id: string;
  username: string;
  email: string;
  isAdmin: boolean;
  bannedAt: string | null;
  isBanned: boolean;
  createdAt: string;
  libraryName: string | null;
  aiDayUsed: number;
  aiMonthUsed: number;
  aiTotalUsed: number;
  ownedCount: number;
  wishedCount: number;
  importsCount: number;
  lastImportStatus: BackgroundJobStatus | null;
  lastImportProgressDone: number | null;
  lastImportProgressTotal: number | null;
  lastImportImportedCount: number | null;
  lastImportAt: string | null;
  lastActivityAt: string | null;
}

// ==================== INTELLIGENCE COLLECTIVE (COUCHE 1.5) & PROMOTION ADMIN ====================

export type CollectiveProposalMode = 'auto' | 'admin_review';
export type CollectiveProposalStatus = 'pending' | 'auto_applied' | 'admin_approved' | 'admin_rejected';

export interface CollectiveProposalView {
  id: string;
  targetType: 'book' | 'series';
  targetId: string;
  targetTitle: string;
  fieldKey: string;
  proposedValue: unknown;
  currentValue: unknown;
  votesFor: number;
  votesAgainstExplicit: number;
  votesAgainstImplicit: number;
  activeLibrariesCount: number;
  ratio: number;
  wilsonLowerBound: number;
  mode: CollectiveProposalMode;
  status: CollectiveProposalStatus;
  rejectedVotesFor: number | null;
  digestedAt: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CollectiveStatusView {
  isActive: boolean;
  activeLibrariesCount: number;
  minActiveLibraries: number;
  activeLibraryMinBooks: number;
  pendingCount: number;
  autoAppliedCount: number;
  approvedCount: number;
  rejectedCount: number;
  lastRunAt: string | null;
  lastDigestAt: string | null;
}

export interface CollectiveSweepReport {
  skipped: boolean;
  reason?: string;
  dryRun: boolean;
  ignoreActivationGate: boolean;
  activeLibrariesCount: number;
  minActiveLibraries: number;
  booksScanned: number;
  autoAppliedCount: number;
  pendingUpsertedCount: number;
  skippedLockedByAdminCount: number;
  skippedRejectedCooldownCount: number;
  proposals: CollectiveProposalView[];
}

export interface AdminPromoteOverrideItemPreview {
  bookId: string;
  title: string;
  changedFields: string[];
  confirmedByAuditLog: boolean;
  overridesUpdatedAt: string | null;
}

export interface AdminPromoteOverridesReport {
  dryRun: boolean;
  adminLibraryId: string | null;
  scannedOverridesCount: number;
  eligibleBooksCount: number;
  promotedBooksCount: number;
  confirmedByAuditLogCount: number;
  skippedPrivateBooksCount: number;
  skippedNoFactualDiffCount: number;
  samples: AdminPromoteOverrideItemPreview[];
}

// ==================== JOURNAL D'ACTIVITÉ DU FOYER ====================

export type HouseholdActivityCategory = 'books' | 'loans' | 'series' | 'household';

export type HouseholdActivityTargetType = 'book' | 'series' | 'library' | 'member' | 'batch';

export type HouseholdActivityActionType =
  | 'book_added_owned'
  | 'book_added_wish'
  | 'book_removed'
  | 'book_created_manual'
  | 'book_edited'
  | 'book_overrides_reset'
  | 'book_replaced'
  | 'book_merged'
  | 'books_batch_status'
  | 'books_batch_genres'
  | 'books_batch_shelf'
  | 'shelves_config_updated'
  | 'photo_committed'
  | 'voice_committed'
  | 'series_batch_committed'
  | 'collection_imported'
  | 'loan_created'
  | 'loan_returned'
  | 'series_attached'
  | 'series_excluded'
  | 'series_merged'
  | 'integral_created'
  | 'series_covers_applied'
  | 'member_joined'
  | 'member_detached'
  | 'invite_code_regenerated'
  | 'detach_policy_updated';

export interface HouseholdActivityDetailItem {
  id?: string | null;
  title: string;
  kind?: 'book' | 'series';
}

export interface HouseholdActivityEventView {
  id: string;
  actorUserId: string | null;
  actorUsername: string;
  actionType: HouseholdActivityActionType;
  category: HouseholdActivityCategory;
  targetType: HouseholdActivityTargetType;
  targetId: string | null;
  targetLabel: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface HouseholdActivityMemberFilter {
  userId: string;
  username: string;
}

export interface HouseholdActivityResponse {
  ok: true;
  events: HouseholdActivityEventView[];
  total: number;
  hasMore: boolean;
  members: HouseholdActivityMemberFilter[];
}
