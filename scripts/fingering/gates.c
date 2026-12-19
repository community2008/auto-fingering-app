// Optional WebAssembly SIMD projection for the two LSTM directions.
// Eight neighbouring rows share each input load. Keep the TypeScript
// grouping and double precision so both paths round to the same float.
enum { rows = 384, columns = 204, block = 8 };
double weights[rows / block][columns][block];
double input[columns];
float bias[rows];
float output[rows];

void gates(void) {
  for (int i = 0; i < rows / block; ++i) {
    double acc[block];
    for (int k = 0; k < block; ++k)
      acc[k] = bias[i * block + k];
    for (int j = 0; j < columns; j += 4) {
      const double (*w)[block] = weights[i] + j;
      const double *x = input + j;
      for (int k = 0; k < block; ++k)
        acc[k] += w[0][k] * x[0] + w[1][k] * x[1]
                + w[2][k] * x[2] + w[3][k] * x[3];
    }
    for (int k = 0; k < block; ++k)
      output[i * block + k] = (float)acc[k];
  }
}
