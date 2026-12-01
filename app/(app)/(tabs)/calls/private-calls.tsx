import { LinearGradient } from 'expo-linear-gradient';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { PageHeader, Screen, Skeleton } from '@components/shared';
import { GradientButton, LucideIcon, Text } from '@components/ui';
import { privateCallApi } from '@services/api/privateCallApi';
import { activePrivateCallStore } from '@services/privateCall/activePrivateCall';
import { profileApi } from '@services/api/profileApi';
import { showToast } from '@utils/toast';
import type {
  PrivateCallHistoryItem,
  PrivateCallRequestItem,
} from '@app-types/privateCall';
import { colors, fontFamily, gradientDirection, layout, palette, radius, spacing, typography, webColors, webGradients } from '@theme';

/* Timings copied from the web screen (PrivateCallScreen.tsx). The backend
 * auto-expires a pending request 60s after it's created — the tick only drives
 * the countdown label. */
const COUNTDOWN_TICK_MS = 1000;
const REQUEST_POLL_MS = 8000;
const HISTORY_PAGE_SIZE = 20;

const secondsUntil = (iso: string): number =>
  Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000));

/**
 * Wall-clock span between accept and end as a compact "1h 5m" / "12m 34s" /
 * "45s". Null when either edge is missing (the call never connected).
 */
const formatCallDuration = (
  acceptedAtUtc: string | null,
  endedAtUtc: string | null,
): string | null => {
  if (!acceptedAtUtc || !endedAtUtc) return null;
  const ms = new Date(endedAtUtc).getTime() - new Date(acceptedAtUtc).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};

type HistoryTone = 'ok' | 'warn' | 'bad' | 'neutral';

/**
 * Raw status / end_reason strings aren't meant for display — translate them
 * into a short label plus a tone so History reads at a glance.
 */
const historyStatusMeta = (
  status: string,
  endReason: string | null,
): { label: string; tone: HistoryTone } => {
  if (status === 'failed') return { label: 'Failed', tone: 'bad' };
  if (status === 'cancelled') return { label: 'Cancelled', tone: 'neutral' };
  if (status === 'terminated') {
    return endReason === 'admin_terminated'
      ? { label: 'Ended by admin', tone: 'neutral' }
      : { label: 'Terminated', tone: 'bad' };
  }
  switch (endReason) {
    case 'user_ended':
    case 'artist_ended':
      return { label: 'Ended normally', tone: 'ok' };
    case 'insufficient_balance':
      return { label: 'Low balance', tone: 'warn' };
    case 'user_reconnect_timeout':
    case 'artist_reconnect_timeout':
    case 'both_disconnected':
      return { label: 'Connection dropped', tone: 'warn' };
    case 'join_timeout':
      return { label: 'Never connected', tone: 'bad' };
    case 'technical_failure':
    case 'token_failure':
      return { label: 'Technical issue', tone: 'bad' };
    case 'admin_terminated':
      return { label: 'Ended by admin', tone: 'neutral' };
    case 'platform_ended':
      return { label: 'Ended by platform', tone: 'neutral' };
    default:
      return {
        label: status.charAt(0).toUpperCase() + status.slice(1),
        tone: 'neutral',
      };
  }
};

const TONE_INK: Record<HistoryTone, string> = {
  ok: webColors.green,
  warn: webColors.gold,
  bad: webColors.danger,
  neutral: webColors.chipText,
};

/** Groups history rows by local calendar day, newest first (list is already newest first). */
const groupHistoryByDay = (items: PrivateCallHistoryItem[]) => {
  const groups: { key: string; label: string; items: PrivateCallHistoryItem[] }[] = [];
  const today = new Date().toDateString();
  items.forEach((item) => {
    const when = item.acceptedAtUtc ?? item.endedAtUtc;
    const d = when ? new Date(when) : null;
    const key = d ? d.toDateString() : 'unknown';
    let label = 'EARLIER';
    if (d) {
      label =
        key === today
          ? 'TODAY'
          : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    }
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, label, items: [item] });
  });
  return groups;
};

/** One loading row of the History list — mirrors the web's `.mitro-skel` set. */
const HistorySkeletonRow = () => (
  <View style={styles.historyRow}>
    <Skeleton width={30} height={30} round={10} />
    <View style={styles.historySkelText}>
      <Skeleton width="55%" height={12} round={6} />
      <Skeleton width="75%" height={10} round={6} />
    </View>
    <Skeleton width={54} height={14} round={6} />
  </View>
);

/** Private 1:1 calls — availability switch, incoming requests, and history. */
const PrivateCallsScreen = () => {
  const router = useRouter();

  const [acceptsPrivateCalls, setAcceptsPrivateCalls] = useState(false);
  const [pricePerMinute, setPricePerMinute] = useState('');
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [isLoadingSettings, setIsLoadingSettings] = useState(true);

  const [requests, setRequests] = useState<PrivateCallRequestItem[]>([]);
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);
  const [, forceTick] = useState(0);

  /** A call already running — the artist backed out without ending it. */
  const [activeCallId, setActiveCallId] = useState<string | null>(null);

  const [history, setHistory] = useState<PrivateCallHistoryItem[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [isLoadingMoreHistory, setIsLoadingMoreHistory] = useState(false);
  const [hasMoreHistory, setHasMoreHistory] = useState(true);

  const historyRef = useRef<PrivateCallHistoryItem[]>([]);
  const loadingMoreRef = useRef(false);

  // Countdown re-render tick for the pending-request rows.
  useEffect(() => {
    const id = setInterval(() => forceTick((n) => n + 1), COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, []);

  // Availability + price come off the artist profile.
  useEffect(() => {
    let cancelled = false;
    profileApi.getProfile().then((r) => {
      if (cancelled) return;
      if (r.success) {
        setAcceptsPrivateCalls(!!r.data.acceptsPrivateCalls);
        if (typeof r.data.privateShowTokenPerMinute === 'number') {
          setPricePerMinute(String(r.data.privateShowTokenPerMinute));
        }
      }
      setIsLoadingSettings(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /*
   * The backend knows whether a call is still running, so ask it rather than
   * trusting only the local record — that is what the web's PrivateCallScreen
   * does. Remember the id so the room can reconnect to it.
   *
   * On first entry to this screen a running call is resumed automatically —
   * same as the Go Live tab and Schedule Session do for broadcasts / group
   * calls. `replace` (not `push`) so backing out of the room doesn't land
   * straight back here and bounce the artist into the call again.
   */
  const autoRejoinCheckedRef = useRef(false);
  const checkActiveCall = useCallback(
    (autoRejoin: boolean) => {
      let cancelled = false;
      privateCallApi.getActive().then(async (r) => {
        if (cancelled || !r.success) return;
        if (r.data.hasActiveSession && r.data.privateCallId) {
          setActiveCallId(r.data.privateCallId);
          await activePrivateCallStore.savePointer(r.data.privateCallId, {
            userId: r.data.userId,
            ratePerMin: r.data.pricePerMinuteSnapshot,
          });
          if (autoRejoin && !cancelled) {
            showToast('Reconnecting to your call in progress…', 'info');
            router.replace('/(app)/(modals)/private-call-room');
          }
        } else {
          setActiveCallId(null);
          activePrivateCallStore.clear();
        }
      });
      return () => {
        cancelled = true;
      };
    },
    [router],
  );

  // Every focus refreshes the card (e.g. after backing out of the room or
  // ending the call); only the first one auto-rejoins.
  useFocusEffect(
    useCallback(() => {
      const autoRejoin = !autoRejoinCheckedRef.current;
      autoRejoinCheckedRef.current = true;
      return checkActiveCall(autoRejoin);
    }, [checkActiveCall]),
  );

  const refreshRequests = useCallback(() => {
    privateCallApi.getRequests().then((r) => r.success && setRequests(r.data));
  }, []);

  useEffect(() => {
    refreshRequests();
    const id = setInterval(refreshRequests, REQUEST_POLL_MS);
    return () => clearInterval(id);
  }, [refreshRequests]);

  const refreshHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    const res = await privateCallApi.getHistory(HISTORY_PAGE_SIZE, 0);
    if (res.success) {
      historyRef.current = res.data;
      setHistory(res.data);
      setHasMoreHistory(res.data.length === HISTORY_PAGE_SIZE);
    }
    setIsLoadingHistory(false);
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  /** Appends the next page — fired once the list is scrolled near its bottom. */
  const loadMoreHistory = useCallback(async () => {
    if (isLoadingHistory || loadingMoreRef.current || !hasMoreHistory) return;
    loadingMoreRef.current = true;
    setIsLoadingMoreHistory(true);
    const res = await privateCallApi.getHistory(
      HISTORY_PAGE_SIZE,
      historyRef.current.length,
    );
    if (res.success) {
      const seen = new Set(historyRef.current.map((h) => h.privateCallId));
      const deduped = res.data.filter((h) => !seen.has(h.privateCallId));
      historyRef.current = [...historyRef.current, ...deduped];
      setHistory(historyRef.current);
      setHasMoreHistory(res.data.length === HISTORY_PAGE_SIZE);
    }
    setIsLoadingMoreHistory(false);
    loadingMoreRef.current = false;
  }, [hasMoreHistory, isLoadingHistory]);

  /**
   * Fired by `Screen` once the page itself is scrolled near its bottom. The
   * list is no longer its own scroller, so this is the only paging trigger.
   */
  const handleHistoryEndReached = useCallback(() => {
    void loadMoreHistory();
  }, [loadMoreHistory]);

  // Turn 1:1 calls on/off (and save the price). Fans can only send requests
  // while this is ON — same contract as the web.
  const handleSaveSettings = useCallback(async () => {
    const next = !acceptsPrivateCalls;
    const trimmed = pricePerMinute.trim();
    const price = trimmed === '' ? undefined : Number(trimmed);
    // Turning ON a paid 1:1 call with no rate makes no sense, so the price
    // is required (and must be a positive number) whenever calls end up ON.
    // Turning OFF doesn't need a rate, but a non-empty value must still be valid.
    if (next && price === undefined) {
      showToast('Enter a price per minute to turn private calls on.', 'error');
      return;
    }
    if (price !== undefined && (!Number.isFinite(price) || price <= 0)) {
      showToast('Enter a price per minute greater than 0.', 'error');
      return;
    }
    setIsSavingSettings(true);
    const res = await privateCallApi.setSettings(next, price);
    if (res.success) {
      setAcceptsPrivateCalls(next);
      showToast('Private call settings updated.', 'success');
    } else {
      showToast(res.error, 'error');
    }
    setIsSavingSettings(false);
  }, [acceptsPrivateCalls, pricePerMinute]);

  const acceptRequest = useCallback(
    async (req: PrivateCallRequestItem) => {
      setBusyRequestId(req.requestId);
      const res = await privateCallApi.acceptRequest(req.requestId);
      if (res.success) {
        setRequests((prev) =>
          prev.filter((p) => p.requestId !== req.requestId),
        );
        router.push({
          pathname: '/(app)/(modals)/private-call-room',
          params: {
            connection: JSON.stringify(res.data),
            fanName: req.userDisplayName,
            ratePerMin: String(req.pricePerMinuteSnapshot),
          },
        });
      } else {
        showToast(res.error, 'error');
        if (
          res.code === 'INSUFFICIENT_BALANCE' ||
          res.error.toLowerCase().includes('coins') ||
          res.error.toLowerCase().includes('balance')
        ) {
          setRequests((prev) =>
            prev.filter((p) => p.requestId !== req.requestId),
          );
        }
      }
      setBusyRequestId(null);
    },
    [router],
  );

  const declineRequest = useCallback(async (req: PrivateCallRequestItem) => {
    setBusyRequestId(req.requestId);
    await privateCallApi.rejectRequest(
      req.requestId,
      'Not available right now',
    );
    setRequests((prev) => prev.filter((p) => p.requestId !== req.requestId));
    setBusyRequestId(null);
  }, []);

  const on = acceptsPrivateCalls;

  return (
    <Screen
      tabBarSpacing
      scrollable
      padded={false}
      contentContainerStyle={styles.content}
      onEndReached={handleHistoryEndReached}
      header={<PageHeader title="Private Calls" onBack={() => router.back()} />}
    >
      <Text style={styles.pageSub}>
        1:1 paid calls — a fan requests, you accept or reject, then connect for
        a live call.
      </Text>

      {/* A call is still running — the only way back into it. */}
      {activeCallId ? (
        <Pressable
          style={styles.resumeCard}
          onPress={() => router.push('/(app)/(modals)/private-call-room')}
          accessibilityRole="button"
          accessibilityLabel="Rejoin call in progress"
        >
          <View style={styles.resumeDot} />
          <View style={styles.resumeCopy}>
            <Text style={styles.resumeTitle}>Call in progress</Text>
            <Text style={styles.resumeSub}>
              You left without ending it — the fan is still being billed.
            </Text>
          </View>
          <View style={styles.resumeCta}>
            <LucideIcon name="phone" size={14} color={webColors.onGreen} />
            <Text style={styles.resumeCtaText}>Rejoin</Text>
          </View>
        </Pressable>
      ) : null}

      <View style={styles.grid}>
        <View style={styles.mainCol}>
          {/* Accept private calls */}
          <LinearGradient
            colors={on ? webGradients.settingsOn : webGradients.settingsOff}
            start={gradientDirection.diagonal.start}
            end={gradientDirection.diagonal.end}
            style={[
              styles.settingsCard,
              on ? styles.settingsCardOn : styles.settingsCardOff,
            ]}
          >
            <View style={styles.settingsCopy}>
              <View
                style={[styles.settingsIcon, on ? styles.settingsIconOn : null]}
              >
                <LucideIcon
                  name="shield-check"
                  size={18}
                  color={on ? webColors.green : webColors.gold}
                />
              </View>
              <View style={styles.settingsCopyText}>
                <View style={styles.settingsTitleRow}>
                  <Text style={styles.settingsTitle}>Accept private calls</Text>
                  {isLoadingSettings ? (
                    <Skeleton width={38} height={20} round={999} />
                  ) : (
                    <View
                      style={[
                        styles.statusPill,
                        on ? styles.statusPillOn : styles.statusPillOff,
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusPillText,
                          { color: on ? webColors.green : webColors.white50 },
                        ]}
                      >
                        {on ? 'ON' : 'OFF'}
                      </Text>
                    </View>
                  )}
                </View>
                <Text style={styles.settingsSub}>
                  Fans can send 1:1 call requests. First 5 minutes are charged
                  upfront.
                </Text>
              </View>
            </View>

            <View style={styles.settingsForm}>
              <View style={styles.inputWrap}>
                <View style={styles.inputIcon} pointerEvents="none">
                  <LucideIcon
                    name="coins"
                    size={13}
                    color={webColors.white40}
                  />
                </View>
                <TextInput
                  value={pricePerMinute}
                  onChangeText={setPricePerMinute}
                  placeholder="Price"
                  placeholderTextColor={webColors.white40}
                  keyboardType="number-pad"
                  editable={!isLoadingSettings}
                  style={styles.input}
                  accessibilityLabel="Price per minute"
                />
                <View style={styles.inputSuffix} pointerEvents="none">
                  <Text style={styles.inputSuffixText}>/min</Text>
                </View>
              </View>

              <GradientButton
                gradient="green"
                textColor="onSuccess"
                label={isSavingSettings ? 'Saving...' : on ? 'Turn off' : 'Turn on'}
                disabled={isSavingSettings || isLoadingSettings}
                onPress={handleSaveSettings}
                accessibilityLabel={on ? 'Turn off private calls' : 'Turn on private calls'}
              />
            </View>
          </LinearGradient>

          {!isLoadingSettings ? (
            <Text style={styles.priceNote}>
              {`Changing the price only saves when you tap the ${on ? '"Turn off"' : '"Turn on"'} button above.`}
            </Text>
          ) : null}

          {/* Pending requests */}
          <View style={styles.panel}>
            <LinearGradient
              colors={webGradients.panel}
              start={gradientDirection.diagonal.start}
              end={gradientDirection.diagonal.end}
              style={StyleSheet.absoluteFill}
              pointerEvents="none"
            />
            <View style={styles.panelHeader}>
              <LucideIcon name="phone" size={19} color={webColors.textStrong} />
              <Text
                style={styles.panelTitle}
              >{`Pending requests (${requests.length})`}</Text>
            </View>

            <ScrollView
              style={styles.panelList}
              contentContainerStyle={styles.panelListContent}
              nestedScrollEnabled
              showsVerticalScrollIndicator={false}
            >
              {requests.length === 0 && !isLoadingSettings && !on ? (
                <View style={styles.emptyState}>
                  <LucideIcon
                    name="phone-off"
                    size={28}
                    color={webColors.gold}
                  />
                  <Text style={[styles.emptyText, styles.emptyTextOff]}>
                    <Text style={styles.emptyStrong}>
                      Private calls are off.
                    </Text>
                    {
                      ' Turn them on above so fans can start sending you requests.'
                    }
                  </Text>
                </View>
              ) : null}

              {requests.length === 0 && (isLoadingSettings || on) ? (
                <View style={styles.emptyState}>
                  <LucideIcon
                    name="phone"
                    size={28}
                    color={webColors.textSoft}
                  />
                  <Text style={styles.emptyText}>
                    No pending requests right now — they&apos;ll show up here
                    the moment a fan sends one.
                  </Text>
                </View>
              ) : null}

              {requests.map((r) => {
                const secsLeft = secondsUntil(r.expiresAtUtc);
                const busy = busyRequestId === r.requestId;
                return (
                  <View key={r.requestId} style={styles.viewerRow}>
                    <LinearGradient
                      colors={webGradients.avatar}
                      start={gradientDirection.diagonal.start}
                      end={gradientDirection.diagonal.end}
                      style={styles.viewerAvatar}
                    >
                      <LucideIcon
                        name="user"
                        size={16}
                        color={webColors.textStrong}
                      />
                    </LinearGradient>

                    <View style={styles.viewerBody}>
                      <Text style={styles.viewerName}>
                        {r.userDisplayName || 'Guest'}
                      </Text>
                      <View style={styles.viewerStatus}>
                        <Text style={styles.viewerStatusText}>
                          {`${r.message ? `"${r.message}" — ` : ''}${r.initialChargeSnapshot} coins for 5 min • `}
                        </Text>
                        <LucideIcon
                          name="clock-3"
                          size={12}
                          color={webColors.textSoft}
                        />
                        <Text
                          style={styles.viewerStatusText}
                        >{` ${secsLeft}s left`}</Text>
                      </View>
                    </View>

                    <Pressable
                      onPress={() => acceptRequest(r)}
                      disabled={busy || secsLeft === 0}
                      style={[
                        styles.circleBtn,
                        busy || secsLeft === 0
                          ? styles.circleBtnDisabled
                          : null,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={`Accept call from ${r.userDisplayName}`}
                    >
                      {busy ? (
                        <ActivityIndicator
                          size="small"
                          color={webColors.textSoft}
                        />
                      ) : (
                        <LucideIcon
                          name="check"
                          size={15}
                          color={webColors.textSoft}
                        />
                      )}
                    </Pressable>

                    <Pressable
                      onPress={() => declineRequest(r)}
                      disabled={busy}
                      style={[
                        styles.circleBtn,
                        busy ? styles.circleBtnDisabled : null,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={`Reject call from ${r.userDisplayName}`}
                    >
                      <LucideIcon
                        name="x"
                        size={15}
                        color={webColors.textSoft}
                      />
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </View>

        {/* History — plain timeline: divider on top, no card box */}
        <View style={styles.historySection}>
          <Text style={styles.historyHeading}>History</Text>
          <Text style={styles.historySub}>Every past private call, most recent first.</Text>

          {isLoadingHistory ? (
            <View style={styles.historyList}>
              {[0, 1, 2, 3].map((i) => (
                <HistorySkeletonRow key={i} />
              ))}
            </View>
          ) : history.length === 0 ? (
            <View style={styles.historyEmpty}>
              <LucideIcon name="phone" size={32} color={colors.textMuted} />
              <Text style={styles.emptyText}>No past private calls yet.</Text>
            </View>
          ) : (
            <View style={styles.historyList}>
              {groupHistoryByDay(history).map((group) => (
                <View key={group.key}>
                  <Text style={styles.dayLabel}>{group.label}</Text>
                  {group.items.map((item, i) => {
                    const meta = historyStatusMeta(item.status, item.endReason);
                    const duration = formatCallDuration(item.acceptedAtUtc, item.endedAtUtc);
                    const when = item.acceptedAtUtc ?? item.endedAtUtc;
                    const time = when
                      ? new Date(when).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase()
                      : 'never accepted';
                    const net = item.totalCoinsCharged - item.totalRefundedCoins;
                    const first = i === 0;
                    const last = i === group.items.length - 1;
                    return (
                      <View key={item.privateCallId} style={styles.tlRow}>
                        <View style={styles.tlRail} pointerEvents="none">
                          <View style={[styles.tlLine, first ? styles.tlLineFirst : null, last ? styles.tlLineLast : null, first && last ? styles.tlLineOnly : null]} />
                          <View style={[styles.tlDot, { borderColor: TONE_INK[meta.tone] }]} />
                        </View>
                        <View style={styles.tlInfo}>
                          <Text style={styles.tlTitle} numberOfLines={1}>{meta.label}</Text>
                          <Text style={styles.tlMeta} numberOfLines={1}>{`${time}${duration ? ` · ${duration}` : ''}`}</Text>
                        </View>
                        <Text style={[styles.tlAmount, net > 0 ? styles.tlAmountPos : null]}>
                          {net > 0 ? `+${net.toLocaleString()}` : net.toLocaleString()}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ))}

              {isLoadingMoreHistory ? (
                <>
                  <HistorySkeletonRow />
                  <HistorySkeletonRow />
                </>
              ) : null}
            </View>
          )}

          <Text style={styles.historyNote}>
            Per-minute totals aren&apos;t tracked yet — only the flat initial
            charge shows above until per-minute billing ships.
          </Text>
        </View>
      </View>
    </Screen>
  );
};

/* Every value below is the computed style of the matching web element
 * (Mitro.Artist.UI — .gsched-* / .pcall-* / .bcast-* / .broadcast-users-panel)
 * at mobile widths, where `.creator-main` pads the page by 12px and the
 * two-column `.gsched-grid` collapses to one column. */
const styles = StyleSheet.create({
  /* --- History timeline --- */
  historySection: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    gap: spacing.xxs,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  historyHeading: { ...typography.metric, color: colors.textPrimary },
  historySub: { ...typography.subtitle, color: colors.textMuted, marginBottom: spacing.sm },
  dayLabel: { ...typography.label, color: colors.textMuted, paddingVertical: spacing.sm, paddingLeft: spacing.lg + spacing.xs },
  // One continuous rail per day: the line fills each row's full height (no
  // overflow, which Android clips) so it joins dot to dot.
  tlRow: { flexDirection: 'row', alignItems: 'stretch', gap: spacing.sm },
  tlRail: { width: 20, alignSelf: 'stretch', alignItems: 'center' },
  tlLine: { position: 'absolute', top: 0, bottom: 0, width: 2, backgroundColor: colors.borderStrong },
  tlLineFirst: { top: spacing.sm + 9 },
  tlLineLast: { bottom: undefined, height: spacing.sm + 9 },
  tlLineOnly: { display: 'none' },
  tlDot: { marginTop: spacing.sm + 2, width: 14, height: 14, borderRadius: radius.pill, borderWidth: 2, backgroundColor: colors.background },
  tlInfo: { flex: 1, gap: spacing.xxs, paddingVertical: spacing.sm },
  tlTitle: { ...typography.h2, color: colors.textPrimary },
  tlMeta: { ...typography.subtitle, color: colors.textMuted },
  tlAmount: { ...typography.h2, color: colors.textMuted, paddingVertical: spacing.sm },
  tlAmountPos: { color: colors.success },
  content: {
    paddingHorizontal: layout.screenPadding,
    paddingTop: 12,
    paddingBottom: 24,
  },

  /* --- .gsched-header --- */
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  back: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: webColors.circleBorder,
    backgroundColor: webColors.chip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCopy: {
    flex: 1,
  },
  eyebrow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  eyebrowText: {
    ...typography.eyebrow,
    color: webColors.pinkLight,
  },
  h1: {
    ...typography.h1,
    marginTop: 4,
    color: webColors.textStrong,
  },
  /* .pcall-page-sub — page gap 20 plus its own -10 margin-top. */
  pageSub: {
    ...typography.subtitle,
    marginTop: 10,
    color: webColors.white50,
  },

  /* --- .gsched-grid / .pcall-main-col --- */
  resumeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    /* No horizontal margin — the content container already owns the gutter,
       and this was inset a further 12 from every other card on the page. */
    padding: 14,
    borderWidth: 1,
    borderColor: webColors.greenBorder,
    borderRadius: 14,
    backgroundColor: webColors.greenPill,
  },
  resumeDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: webColors.green,
  },
  resumeCopy: { flex: 1, minWidth: 0, gap: 2 },
  resumeTitle: {
    ...typography.h3,
    color: webColors.textStrong,
  },
  resumeSub: {
    ...typography.bodySm,
    color: webColors.textSoft,
  },
  resumeCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: webColors.green,
  },
  resumeCtaText: {
    ...typography.buttonSm,
    color: webColors.onGreen,
  },
  grid: {
    marginTop: 20,
    gap: 20,
  },
  mainCol: {
    gap: 16,
  },

  /* --- .bcast-price-card.pcall-settings-card --- */
  settingsCard: {
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 14,
    borderWidth: 1,
    gap: 14,
  },
  settingsCardOn: {
    borderColor: webColors.greenBorder,
  },
  settingsCardOff: {
    borderColor: webColors.cardBorder,
  },
  settingsCopy: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  settingsIcon: {
    width: 32,
    height: 32,
    marginTop: 1,
    borderRadius: 16,
    backgroundColor: webColors.goldChip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsIconOn: {
    backgroundColor: webColors.greenChip,
  },
  settingsCopyText: {
    flex: 1,
  },
  settingsTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  settingsTitle: {
    ...typography.h3,
    color: webColors.textStrong,
  },
  /* .pcall-status-pill — the web's 1px ring is drawn as a border here. */
  statusPill: {
    marginLeft: 8,
    paddingVertical: 1,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusPillOn: {
    backgroundColor: webColors.greenPill,
    borderColor: webColors.greenRing,
  },
  statusPillOff: {
    backgroundColor: webColors.offPill,
    borderColor: webColors.offPillRing,
  },
  statusPillText: {
    ...typography.badge,
  },
  settingsSub: {
    ...typography.bodySm,
    marginTop: 3,
    color: webColors.textSoft,
  },

  /* --- .bcast-price-card-form.pcall-settings-form --- */
  settingsForm: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  /* The web input shrinks to fill the row at phone widths. */
  inputWrap: {
    flex: 1,
    justifyContent: 'center',
  },
  input: {
    ...typography.input,
    height: 40,
    paddingLeft: 30,
    paddingRight: 38,
    paddingVertical: 0,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: webColors.inputBorder,
    backgroundColor: webColors.inputFill,
    color: webColors.textStrong,
    textAlignVertical: 'center',
  },
  inputIcon: {
    position: 'absolute',
    left: 11,
    zIndex: 1,
  },
  inputSuffix: {
    position: 'absolute',
    right: 11,
    zIndex: 1,
  },
  inputSuffixText: {
    ...typography.label,
    color: webColors.white40,
  },
  /* `.bcast-price-card-form button` shares --radius-sm with the input beside
     it, so this is 10 like the price field — not a pill. The radius is
     repeated on the gradient itself because Android does not reliably clip a
     child to the parent's rounded corners, which left it looking square. */
  ctaWrap: {
    borderRadius: 10,
    overflow: 'hidden',
  },
  cta: {
    height: 40,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaDisabled: {
    opacity: 0.7,
  },
  ctaLabel: {
    ...typography.button,
    color: webColors.onGreen,
  },
  pressed: {
    opacity: 0.9,
  },

  /* .gcall-note.pcall-price-note — the web also drops it to 65% opacity. */
  priceNote: {
    ...typography.bodySm,
    marginBottom: 12.5,
    color: webColors.textSoft,
    opacity: 0.65,
  },

  /* --- .broadcast-users-panel --- */
  panel: {
    height: 240,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: webColors.panelBorder,
    backgroundColor: webColors.panelFill,
    overflow: 'hidden',
    shadowColor: palette.black,
    shadowOffset: { width: 0, height: 20 },
    shadowOpacity: 0.38,
    shadowRadius: 29,
    elevation: 8,
  },
  panelHeader: {
    height: 54,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: webColors.panelHeader,
  },
  panelTitle: {
    ...typography.h2,
    color: webColors.textStrong,
  },
  panelList: {
    flex: 1,
  },
  panelListContent: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 2,
  },

  /* --- .gcall-empty-state.pcall-empty-state --- */
  emptyState: {
    paddingVertical: 24,
    paddingHorizontal: 12,
    alignItems: 'center',
    gap: 14,
  },
  emptyText: {
    ...typography.body,
    textAlign: 'center',
    color: webColors.textSoft,
  },
  emptyTextOff: {
    color: webColors.gold,
  },
  emptyStrong: {
    fontFamily: fontFamily.bold,
    color: webColors.textStrong,
  },

  /* --- .bcast-activity-row.bcast-viewer-row --- */
  viewerRow: {
    flexDirection: 'row',
    /* .bcast-activity-row { align-items: flex-start } */
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  viewerAvatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /* The web row is a <p> with the name and the status inline; at phone width
     that paragraph wraps, dropping the status (margin-left:auto) onto its own
     right-aligned line. Same two lines here — never a truncated name. */
  viewerBody: {
    flex: 1,
  },
  viewerName: {
    ...typography.bodyLg,
    color: webColors.textStrong,
  },
  viewerStatus: {
    alignSelf: 'flex-end',
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
  },
  viewerStatusText: {
    ...typography.bodySm,
    color: webColors.textSoft,
  },
  circleBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: webColors.offPillRing,
    backgroundColor: webColors.chip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleBtnDisabled: {
    opacity: 0.6,
  },

  /* --- .gsched-side-card.pcall-history-card --- */
  sideCard: {
    paddingVertical: 18,
    paddingHorizontal: 20,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: webColors.panelBorder,
    backgroundColor: webColors.sideCardFill,
    overflow: 'hidden',
    shadowColor: palette.black,
    shadowOffset: { width: 0, height: 16 },
    shadowOpacity: 0.3,
    shadowRadius: 21,
    elevation: 6,
  },
  sideCardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sideCardTitle: {
    ...typography.h3,
    color: webColors.textStrong,
  },
  sideCardSub: {
    ...typography.bodySm,
    marginTop: 4,
    marginBottom: 14,
    color: webColors.white40,
  },

  /* --- .pcall-history-list / .pcall-history-row --- */
  /**
   * No `maxHeight` on purpose: the rows used to live in a nested 420px
   * scroller, so the page-level scroll never reached the end of the list and
   * the next page was never requested. The list now grows with the page and
   * `Screen`'s `onEndReached` does the paging, exactly like Transactions.
   */
  historyList: {
    marginTop: 4,
    paddingRight: 4,
  },
  historyEmpty: {
    paddingVertical: 48,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 14,
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 2,
    borderBottomWidth: 1,
    borderBottomColor: webColors.hairline,
  },
  historyRowLast: {
    borderBottomWidth: 0,
  },
  historySkelText: {
    flex: 1,
    gap: 7,
  },
  historyIcon: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  historyInfo: {
    flex: 1,
    gap: 2,
  },
  historyTitle: {
    ...typography.bodyLg,
    color: webColors.textStrong,
  },
  historyMeta: {
    ...typography.bodySm,
    color: webColors.white45,
  },
  historyAmount: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  historyAmountText: {
    ...typography.buttonSm,
    color: webColors.textStrong,
  },
  historyNote: {
    ...typography.bodySm,
    marginTop: 14,
    color: webColors.textSoft,
  },
});

export default PrivateCallsScreen;
