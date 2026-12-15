#include <Servo.h>

// base yaw, shoulder, elbow, wrist, gripper
Servo sv[5];
const int PINS[5] = {9, 10, 11, 6, 5};
float pos[5] = {90, 90, 120, 90, 10};

void moveTo(float b, float s, float e, float w, float g, int ms) {
  float start[5]; for (int i = 0; i < 5; i++) start[i] = pos[i];
  float goal[5] = {b, s, e, w, g};
  int steps = ms / 20;
  for (int k = 1; k <= steps; k++) {
    float t = (float)k / steps;
    t = t * t * (3 - 2 * t);  // smoothstep
    for (int i = 0; i < 5; i++) { pos[i] = start[i] + (goal[i] - start[i]) * t; sv[i].write((int)(pos[i] + 0.5)); }
    delay(20);
  }
}

void setup() {
  Serial.begin(115200);
  for (int i = 0; i < 5; i++) { sv[i].attach(PINS[i]); sv[i].write((int)pos[i]); }
  delay(500);
  Serial.println("above pen");
  moveTo(45, 65, 132, 73, 10, 1200);
  Serial.println("descend");
  moveTo(45, 67, 107, 96, 10, 700);
  Serial.println("grip");
  moveTo(45, 67, 107, 96, 75, 500);
  delay(200);
  Serial.println("lift");
  moveTo(45, 57, 157, 57, 75, 900);
  Serial.println("swing to stand");
  moveTo(135, 57, 157, 57, 75, 1500);
  Serial.println("lower");
  moveTo(135, 67, 120, 83, 75, 700);
  Serial.println("release");
  moveTo(135, 67, 120, 83, 10, 400);
  delay(300);
  moveTo(135, 57, 157, 57, 10, 600);
  moveTo(90, 90, 120, 90, 10, 1000);
  Serial.println("done");
}

void loop() {}
