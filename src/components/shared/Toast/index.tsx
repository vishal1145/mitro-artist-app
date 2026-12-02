import { Pressable, StyleSheet, View } from 'react-native';
import RNToast, {
  type ToastConfig,
  type ToastConfigParams,
} from 'react-native-toast-message';

import { LucideIcon } from '@components/ui';
import { Text } from '@components/ui/Text';
import { colors, radius, spacing } from '@theme';
import { notificationVisual } from '@utils/notifications';
import { rf } from '@utils/responsive';
import { POPUP_TOAST_TYPE } from '@utils/toast';

import PopupToast from './AppToast';

const AppNotificationToast = ({
  text1,
  text2,
  props,
}: ToastConfigParams<{ type?: string }>) => {
  const visual = notificationVisual(props?.type ?? '');

  return (
    <View style={styles.card}>
      <View style={[styles.iconWrap, { backgroundColor: visual.fill }]}>
        <LucideIcon name={visual.icon} size={rf(16)} color={visual.tint} />
      </View>
      <View style={styles.textWrap}>
        {text1 ? (
          <Text variant="bodyLg" color="textPrimary" numberOfLines={1}>
            {text1}
          </Text>
        ) : null}
        {text2 ? (
          <Text variant="bodySm" color="textMuted" numberOfLines={2}>
            {text2}
          </Text>
        ) : null}
      </View>
    </View>
  );
};

/**
 * The whole toast is one Pressable so the row's own `onPress` (set per-call
 * in `showNotificationToast`) fires on tap anywhere in the card, not just an
 * inner element.
 */
const AppNotificationToastPressable = (
  params: ToastConfigParams<{ type?: string }>,
) => (
  <Pressable
    onPress={params.onPress}
    accessibilityRole="button"
    style={styles.pressable}
  >
    <AppNotificationToast {...params} />
  </Pressable>
);

export const toastConfig: ToastConfig = {
  /** Push / hub notifications — `showToast`, `showNotificationToast`. */
  appNotification: AppNotificationToastPressable,
  /** Form / auth / API feedback — `showPopupToast`. Web `.popup-toast` parity. */
  [POPUP_TOAST_TYPE]: PopupToast,
};

/**
 * Mount once at the app root — see app/_layout.tsx. Hosts every toast card in
 * the app; add variants to `toastConfig` above rather than mounting a second
 * host.
 */
export const NotificationToastHost = () => <RNToast config={toastConfig} />;

const styles = StyleSheet.create({
  pressable: {
    width: '92%',
  },
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    // Opaque base so the toast never lets the screen bleed through
    // (colors.card is translucent — rgba .72 — which read as transparent).
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.card,
    padding: spacing.md,
  },
  iconWrap: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.pinkSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textWrap: {
    flex: 1,
    gap: 2,
  },
});
