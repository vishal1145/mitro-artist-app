import { Image } from 'expo-image';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import logo from '@static/images/logo-stacked.png';

export interface AuthLogoProps {
  /** Kept for API compatibility; the auth logo is a fixed size in both apps. */
  size?: number;
}

/**
 * Auth-screen brand logo: the stacked Mitro logo (same artwork as the splash).
 * Fixed 87x150 so it matches the user app's AuthPage logo exactly.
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
    width: 87,
    height: 150,
  },
});
