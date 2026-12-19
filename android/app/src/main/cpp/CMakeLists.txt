cmake_minimum_required(VERSION 3.22)
project(afmujoco CXX)

add_library(afmujoco SHARED afmujoco_jni.cpp)
target_include_directories(afmujoco PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/mujoco/include)
target_compile_options(afmujoco PRIVATE -O2 -fvisibility=hidden)

add_library(mujoco SHARED IMPORTED)
set_target_properties(mujoco PROPERTIES
    IMPORTED_LOCATION ${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libmujoco.so)

find_library(log-lib log)
target_link_libraries(afmujoco mujoco ${log-lib})
