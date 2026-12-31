import { useState, useCallback } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  RefreshControl,
  Platform,
  Modal,
  Pressable,
} from "react-native";
import { toast } from "../../../src/toast";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused } from "expo-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getJobWindow, type JobFilter, cancelJob, cancelAllJobs, type Job } from "../../../src/api/client";
import { TAB_CONTENT_PADDING, SOURCE_COLORS, DEFAULT_SOURCE_COLOR, PLUGIN_LABELS } from "../../../src/constants";
import { colors, radius } from "../../../src/theme";

function confirmAction(title: string, message: string, onConfirm: () => void) {
  if (Platform.OS === "web") {
    if (window.confirm(`${title}\n${message}`)) {
      onConfirm();
    }
  } else {
    Alert.alert(title, message, [
      { text: "いいえ", style: "cancel" },
      { text: "OK", style: "destructive", onPress: onConfirm },
    ]);
  }
}

const STATUS_CONFIG: Record<
  string,
  { icon: keyof typeof Ionicons.glyphMap; color: string; label: string }
> = {
  pending: { icon: "time-outline", color: colors.textSecondary, label: "待機" },
  running: { icon: "arrow-down-circle", color: colors.orange, label: "実行中" },
  done: { icon: "checkmark-circle", color: colors.success, label: "完了" },
  error: { icon: "alert-circle", color: colors.error, label: "エラー" },
  cancelled: { icon: "close-circle", color: colors.neutral, label: "中止" },
};

const FILTERS: { key: JobFilter; label: string }[] = [
  { key: "all", label: "すべて" },
  { key: "active", label: "実行中" },
  { key: "done", label: "完了" },
  { key: "error", label: "エラー" },
];

const PAGE_SIZE = 30;

function dmmStatus(job: Job): string | null {
  if (job.pluginId !== "dmmbooks") return null;
  if (job.status === "error" && job.error === "Viewer not initialized or no pages detected") {
    return "ビューアーからページ情報を取得できず、ダウンロードを開始できませんでした。";
  }
  if (job.status === "pending" && job.retryCount > 0) return "再試行待ち";
  if (job.status === "running" && job.progress === 0 && !job.message) {
    return job.retryCount > 0
      ? `ダウンロードの準備中（再試行 ${job.retryCount}回目）`
      : "ダウンロードの準備中";
  }
  return null;
}

function formatTime(dateStr: string | null): string {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(start: string | null, end: string | null): string {
  if (!start) return "";
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  const sec = Math.round((e - s) / 1000);
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const remainSec = sec % 60;
  return `${min}分${remainSec}秒`;
}

export default function JobsScreen() {
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const isFocused = useIsFocused();
  const [filter, setFilter] = useState<JobFilter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  // Refresh every loaded row together so an older running job cannot stay frozen.
  const { data, isLoading, isPlaceholderData, refetch } = useQuery({
    queryKey: ["jobs", filter, limit],
    queryFn: () => getJobWindow(filter, limit),
    placeholderData: (previous, query) => query?.queryKey[1] === filter ? previous : undefined,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: isFocused ? 3000 : false,
  });
  const { items: filteredJobs = [], activeCount = 0, pendingCount = 0 } = data ?? {};

  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  }, [refetch]);

  const loadMore = () => {
    if (data?.hasMore && !isPlaceholderData) setLimit(limit + PAGE_SIZE);
  };

  const cancelMutation = useMutation({
    mutationFn: cancelJob,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["jobs"] }),
    onError: (err: Error) => {
      toast.error("エラー", { description: err.message });
    },
  });

  const cancelAllMutation = useMutation({
    mutationFn: cancelAllJobs,
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["jobs"] });
      const total = data.pendingCancelled + data.runningCancelled;
      toast.success(`${total}件のジョブをキャンセルしました`);
    },
    onError: (err: Error) => {
      toast.error("エラー", { description: err.message });
    },
  });

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selectedJob = filteredJobs.find(job => job.id === selectedId);

  const renderJob = ({ item }: { item: Job }) => {
    const cfg = STATUS_CONFIG[item.status] ?? STATUS_CONFIG.pending;
    const statusText = dmmStatus(item);
    const isRunning = item.status === "running";
    const progressPct = Math.round(item.progress * 100);
    const isPending = item.status === "pending";
    const label = item.titleName
      ? item.volumeNum != null
        ? `${item.titleName} ${item.volumeNum}${item.unit === "ep" ? "話" : "巻"}`
        : item.titleName
      : item.pluginId;

    return (
      <TouchableOpacity style={styles.row} activeOpacity={0.7} onPress={() => setSelectedId(item.id)}>
        <Ionicons name={cfg.icon} size={16} color={cfg.color} style={styles.rowIcon} />
        <View style={styles.rowBody}>
          <View style={styles.rowMain}>
            <View style={styles.rowTitleRow}>
              <Text style={[styles.pluginTag, { backgroundColor: (SOURCE_COLORS[item.pluginId] ?? DEFAULT_SOURCE_COLOR).bg, color: (SOURCE_COLORS[item.pluginId] ?? DEFAULT_SOURCE_COLOR).text }]}>
                {PLUGIN_LABELS[item.pluginId] ?? item.pluginId}
              </Text>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {label}
              </Text>
            </View>
            <Text style={styles.rowTime}>{formatTime(item.createdAt)}</Text>
          </View>
          {statusText && (
            <Text style={[styles.statusText, item.status === "error" && { color: colors.errorLight }]}>
              {statusText}
            </Text>
          )}
          {isRunning && progressPct > 0 && (
            <View style={styles.progressRow}>
              <View style={styles.progressBar}>
                <View style={[styles.progressFill, { width: `${progressPct}%` }]} />
              </View>
              <Text style={styles.progressText}>{progressPct}%</Text>
            </View>
          )}
          {isRunning && progressPct === 0 && item.message && /^\d+$/.test(item.message) && (
            <View style={styles.pageCountRow}>
              <Ionicons name="documents-outline" size={12} color={colors.accentLight} />
              <Text style={styles.pageCountText}>{item.message}ページ DL済</Text>
            </View>
          )}
        </View>
        {(isPending || isRunning) && (
          <TouchableOpacity
            style={styles.cancelBtn}
            onPress={(e) => {
              e.stopPropagation();
              confirmAction(
                "キャンセル",
                isRunning
                  ? "実行中のジョブをキャンセルしますか？\nダウンロード済みのファイルは削除されます。"
                  : "このジョブをキャンセルしますか？",
                () => cancelMutation.mutate(item.id)
              );
            }}
          >
            <Ionicons name="close" size={14} color={colors.errorLight} />
          </TouchableOpacity>
        )}
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, Platform.OS === "ios" && { paddingTop: insets.top + TAB_CONTENT_PADDING }]}>
      {/* Filter tabs */}
      <View style={styles.filterRow}>
        {FILTERS.map((f) => (
          <TouchableOpacity
            key={f.key}
            style={[
              styles.filterTab,
              filter === f.key && styles.filterTabActive,
            ]}
            onPress={() => {
              if (filter !== f.key) {
                setFilter(f.key);
                setLimit(PAGE_SIZE);
                setSelectedId(null);
              }
            }}
          >
            <Text
              style={[
                styles.filterText,
                filter === f.key && styles.filterTextActive,
              ]}
            >
              {f.label}
            </Text>
            {f.key === "active" && activeCount > 0 && (
              <View style={styles.filterBadge}>
                <Text style={styles.filterBadgeText}>{activeCount}</Text>
              </View>
            )}
          </TouchableOpacity>
        ))}
        {pendingCount > 0 && (
          <TouchableOpacity
            style={styles.cancelAllBtn}
            onPress={() =>
              confirmAction(
                "全キャンセル",
                `待機中${pendingCount}件を含む全ジョブをキャンセルしますか？`,
                () => cancelAllMutation.mutate(),
              )
            }
          >
            <Ionicons name="stop-circle-outline" size={14} color={colors.errorLight} />
            <Text style={styles.cancelAllText}>全キャンセル</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Job list */}
      {isLoading ? (
        <ActivityIndicator
          size="large"
          style={{ marginTop: 40 }}
          color={colors.accentLight}
        />
      ) : (
        <FlatList
          key={filter}
          data={filteredJobs}
          keyExtractor={(item) => `job-${item.id}`}
          renderItem={renderJob}
          contentContainerStyle={{ paddingBottom: 20 }}
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={colors.accentLight}
              colors={[colors.accentLight]}
            />
          }
          ListFooterComponent={
            isPlaceholderData ? (
              <ActivityIndicator size="small" color={colors.textMuted} style={{ marginVertical: 12 }} />
            ) : null
          }
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <Ionicons
                name="download-outline"
                size={48}
                color={colors.borderAccent}
                style={{ marginBottom: 12 }}
              />
              <Text style={styles.emptyTitle}>
                {filter === "all"
                  ? "ジョブはありません"
                  : "該当するジョブがありません"}
              </Text>
              <Text style={styles.emptyHint}>
                ライブラリからダウンロードを開始するとここに表示されます
              </Text>
            </View>
          }
        />
      )}

      {/* Job detail modal */}
      <Modal
        visible={!!selectedJob}
        transparent
        animationType="fade"
        onRequestClose={() => setSelectedId(null)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setSelectedId(null)}>
          <Pressable style={styles.modalContent} onPress={(e) => e.stopPropagation()}>
            {selectedJob && (() => {
              const cfg = STATUS_CONFIG[selectedJob.status] ?? STATUS_CONFIG.pending;
              const jobLabel = selectedJob.titleName
                ? selectedJob.volumeNum != null
                  ? `${selectedJob.titleName} ${selectedJob.volumeNum}${selectedJob.unit === "ep" ? "話" : "巻"}`
                  : selectedJob.titleName
                : selectedJob.pluginId;
              return (
                <>
                  <View style={styles.modalHeader}>
                    <Ionicons name={cfg.icon} size={18} color={cfg.color} />
                    <Text style={styles.modalTitle}>{jobLabel}</Text>
                  </View>
                  <View style={styles.modalRows}>
                    <View style={styles.modalRow}>
                      <Text style={styles.modalLabel}>ステータス</Text>
                      <Text style={[styles.modalValue, { color: cfg.color }]}>{cfg.label}</Text>
                    </View>
                    <View style={styles.modalRow}>
                      <Text style={styles.modalLabel}>プラグイン</Text>
                      <Text style={styles.modalValue}>{selectedJob.pluginId}</Text>
                    </View>
                    {selectedJob.createdAt && (
                      <View style={styles.modalRow}>
                        <Text style={styles.modalLabel}>作成日時</Text>
                        <Text style={styles.modalValue}>{formatTime(selectedJob.createdAt)}</Text>
                      </View>
                    )}
                    {selectedJob.startedAt && (
                      <View style={styles.modalRow}>
                        <Text style={styles.modalLabel}>所要時間</Text>
                        <Text style={styles.modalValue}>{formatDuration(selectedJob.startedAt, selectedJob.finishedAt)}</Text>
                      </View>
                    )}
                    {selectedJob.error && (
                      <View style={styles.modalErrorRow}>
                        <Text style={styles.modalLabel}>エラー</Text>
                        <Text style={styles.modalErrorText}>{dmmStatus(selectedJob) ?? selectedJob.error}</Text>
                      </View>
                    )}
                  </View>
                  <TouchableOpacity style={styles.modalClose} onPress={() => setSelectedId(null)}>
                    <Text style={styles.modalCloseText}>閉じる</Text>
                  </TouchableOpacity>
                </>
              );
            })()}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg, padding: 16 },

  // Filters
  filterRow: {
    flexDirection: "row",
    gap: 6,
    marginBottom: 12,
  },
  filterTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.bgCard,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  filterTabActive: {
    backgroundColor: colors.accentDim,
  },
  filterText: { color: colors.textMuted, fontSize: 13, fontWeight: "600" },
  filterTextActive: { color: colors.accentLight },
  filterBadge: {
    backgroundColor: colors.accent,
    borderRadius: 10,
    minWidth: 18,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  filterBadgeText: { color: colors.white, fontSize: 10, fontWeight: "700" },

  cancelAllBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.errorBg,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginLeft: "auto",
  },
  cancelAllText: {
    color: colors.errorLight,
    fontSize: 12,
    fontWeight: "700",
  },

  // Row (compact)
  row: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.bgCard,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 4,
  },
  rowIcon: {
    marginRight: 10,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },
  rowMain: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  pluginTag: {
    fontSize: 10,
    fontWeight: "600",
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    overflow: "hidden",
  },
  rowTitle: {
    color: colors.textLight,
    fontSize: 13,
    fontWeight: "600",
    flex: 1,
  },
  rowTime: {
    color: colors.textMuted,
    fontSize: 11,
    flexShrink: 0,
  },

  statusText: { color: colors.textSecondary, fontSize: 12, marginTop: 4 },

  // Progress (inline)
  progressRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  progressBar: {
    flex: 1,
    height: 4,
    backgroundColor: colors.borderAccent,
    borderRadius: 2,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    backgroundColor: colors.accent,
    borderRadius: 2,
  },
  progressText: {
    color: colors.textSecondary,
    fontSize: 11,
    fontWeight: "600",
    width: 32,
    textAlign: "right",
  },

  // Sub-info
  pageCountRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginTop: 3,
  },
  pageCountText: { color: colors.accentLight, fontSize: 11, fontWeight: "600" },

  // Cancel
  cancelBtn: {
    marginLeft: 8,
    backgroundColor: colors.errorBg,
    borderRadius: 12,
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },

  // Empty
  emptyContainer: { alignItems: "center", marginTop: 60 },
  emptyTitle: { color: colors.textSecondary, fontSize: 16, fontWeight: "600" },
  emptyHint: {
    color: colors.textMuted,
    fontSize: 14,
    marginTop: 4,
    textAlign: "center",
    paddingHorizontal: 20,
  },

  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  modalContent: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.md,
    padding: 20,
    width: "100%",
    maxWidth: 360,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 16,
  },
  modalTitle: {
    color: colors.textLight,
    fontSize: 15,
    fontWeight: "700",
    flex: 1,
  },
  modalRows: {
    gap: 10,
  },
  modalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  modalLabel: {
    color: colors.textMuted,
    fontSize: 13,
  },
  modalValue: {
    color: colors.textSecondary,
    fontSize: 13,
    fontWeight: "600",
  },
  modalErrorRow: {
    gap: 4,
  },
  modalErrorText: {
    color: colors.error,
    fontSize: 12,
    lineHeight: 18,
  },
  modalClose: {
    marginTop: 20,
    alignItems: "center",
    paddingVertical: 10,
    backgroundColor: colors.accentDim,
    borderRadius: radius.sm,
  },
  modalCloseText: {
    color: colors.accentLight,
    fontSize: 14,
    fontWeight: "700",
  },
});
