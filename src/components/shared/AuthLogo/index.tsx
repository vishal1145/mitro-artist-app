import { Image } from 'expo-image';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import logo from '@static/images/icon-adaptive.png';

export interface AuthLogoProps {
  /** Kept for API compatibility; the auth logo is a fixed size in both apps. */
  size?: number;
}

/**
 * Auth-screen brand logo: the Mitro M mark only (no wordmark), same artwork
 * as the app icon / splash. Square 120x120, centred.
 */
const AuthLogoComponent = (_props: AuthLogoProps) => (
  <View style={styles.wrap} accessibilityRole="image" accessibilityLabel="Mitro">
    <Image source={logo} style={styles.image} contentFit="contain" transition={150} />
  </View>
);

export const AuthLogo = memo(AuthLogoComponent);

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    width: 120,
    height: 120,
  },
});
