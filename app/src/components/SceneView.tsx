import React from "react";
import { Image, StyleSheet, View } from "react-native";

const SCENE_IMAGES = [
  require("../../assets/scenes/scene1.webp"),
  require("../../assets/scenes/scene2.webp"),
  require("../../assets/scenes/scene3.webp"),
  require("../../assets/scenes/scene4.webp"),
];

// Landscape layout: artwork lives in its own area, fully visible,
// aspect ratio preserved (contain = no crop, no distortion).
export function SceneView({ sceneIndex }: { sceneIndex: number }) {
  return (
    <View style={styles.container}>
      <Image
        source={SCENE_IMAGES[sceneIndex - 1]}
        style={styles.image}
        resizeMode="contain"
        accessibilityLabel={`Scene ${sceneIndex}`}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
});
