#include "main.h"
#include "lemlib/api.hpp"

// Example file for trying the visualizer. Open it and click the Auton Visualizer icon.

const double TILE = 24;
#define SCORE_TIME 650

void leftDouble(lemlib::Chassis &chassis, pros::Motor &cascadeLeft, pros::Motor &cascadeRightTop, pros::Motor &cascadeRightBottom, pros::adi::DigitalOut &claw) {
         claw.set_value(false);
    chassis.setPose(63, 0, 270);


    // go to spot
    chassis.moveToPose(55, 0, 270, 1000, {.maxSpeed=80, .minSpeed=10, .earlyExitRange=1});
    cascadeLeft.move_voltage(12000);
    cascadeRightTop.move_voltage(12000);
    cascadeRightBottom.move_voltage(12000);
    pros::delay(600);
    cascadeLeft.move_voltage(0);
    cascadeRightTop.move_voltage(0);
    cascadeRightBottom.move_voltage(0);
    chassis.waitUntilDone();

    //go back
    chassis.moveToPose(73, 0, 270, 1000, {.forwards=false, .maxSpeed=80, .minSpeed=70});
    chassis.waitUntilDone();

    //go forward
    chassis.moveToPose(55, 0, 270, 500, {.maxSpeed=100, .minSpeed=60});
    chassis.waitUntilDone();

    //go back
    chassis.moveToPose(73, 0, 270, 1000, {.forwards=false, .maxSpeed=80, .minSpeed=70});
    chassis.waitUntilDone();

    //go forward again
    chassis.moveToPose(53, 0, 270, 1000, {.maxSpeed=100, .minSpeed=50});
    chassis.waitUntilDone();

    //turn
    chassis.moveToPose(53, 0, 180, 900, {.maxSpeed=50, .minSpeed=10, .earlyExitRange=1});
    chassis.waitUntilDone();

    chassis.moveToPose(52, -24, 180, 2000, {.maxSpeed=127, .minSpeed=60});

    chassis.waitUntilDone();

    pros::delay(500);

    cascadeLeft.move_voltage(-12000);
    cascadeRightTop.move_voltage(-12000);
    cascadeRightBottom.move_voltage(-12000);
    pros::delay(650);
    cascadeLeft.move_voltage(0);
    cascadeRightTop.move_voltage(0);
    cascadeRightBottom.move_voltage(0);

    chassis.moveToPoint(53, -25, 360, {.maxSpeed=40, .minSpeed=0}); //was 600 delay


    pros::delay(370);

    claw.set_value(true);

    //return to spot
    chassis.moveToPose(53, -15, 180, 600, {.forwards=false, .maxSpeed=127, .minSpeed=60});
    chassis.waitUntilDone();


    claw.set_value(true);

    //turn to pin
    chassis.moveToPose(53, -15, 270, 500, {.maxSpeed=40, .minSpeed=10, .earlyExitRange=5});
    chassis.waitUntilDone();

    //go to pin, make thing down
    chassis.moveToPose(37, -15, 221, 1200, {.maxSpeed=120, .minSpeed=70, .earlyExitRange=5});

    cascadeLeft.move_voltage(-12000);
    cascadeRightTop.move_voltage(-12000);
    cascadeRightBottom.move_voltage(-12000);
    pros::delay(500);
    cascadeLeft.move_voltage(0);
    cascadeRightTop.move_voltage(0);
    cascadeRightBottom.move_voltage(0);

    chassis.waitUntilDone();

    // final approach
    chassis.moveToPose(26.2, -26.7, 210, 1800, {.maxSpeed=25, .minSpeed=1});
    chassis.waitUntilDone();

    //Eat pin
    pros::delay(50);

    claw.set_value(false);

    pros::delay(200);

    cascadeLeft.move_voltage(12000);
    cascadeRightTop.move_voltage(12000);
    cascadeRightBottom.move_voltage(12000);

    pros::delay(100);
    //turn around
    chassis.moveToPose(32, -20, 145, 900, {.maxSpeed=20, .minSpeed=1, .earlyExitRange=5});

    pros::delay(600);

    //move to goal
    chassis.moveToPose(49, -25, 90, 1500, {.maxSpeed=90, .minSpeed=0, .earlyExitRange=1});

    pros::delay(0);

    cascadeLeft.move_voltage(0);
    cascadeRightTop.move_voltage(0);
    cascadeRightBottom.move_voltage(0);

    chassis.waitUntilDone();

    //score :D
    cascadeLeft.move_voltage(-12000);
    cascadeRightTop.move_voltage(-12000);
    cascadeRightBottom.move_voltage(-12000);
    chassis.moveToPoint(52, -25, 1000, {.maxSpeed=40, .minSpeed=10});
    pros::delay(300);

    claw.set_value(true);

    pros::delay(10);

    chassis.moveToPose(40, -15, 340, 2000, {.forwards=false, .maxSpeed=120, .minSpeed=100});
    chassis.waitUntilDone();
    chassis.moveToPose(0, -35, 350, 2000, {.forwards=false, .maxSpeed=120, .minSpeed=80});
    chassis.waitUntilDone();
}

// A second routine showing turns, swings, constants and waitUntil.
void skillsDemo(lemlib::Chassis &chassis, pros::Motor &intake) {
    chassis.setPose(-60, -TILE, 90);

    // drive out and start intake partway
    chassis.moveToPoint(-TILE, -TILE, 1500);
    chassis.waitUntil(12);
    intake.move_voltage(12000);
    chassis.waitUntilDone();

    // face the corner
    chassis.turnToHeading(135, 800);
    chassis.waitUntilDone();

    // swing into the corner
    chassis.swingToHeading(180, lemlib::DriveSide::LEFT, 1000);
    chassis.waitUntilDone();

    chassis.turnToPoint(0, 0, 800, {.forwards = false});
    chassis.moveToPoint(0, 0, 2000, {.forwards = false, .maxSpeed = 90}, false);
    pros::delay(SCORE_TIME);
    intake.move_voltage(0);
}
